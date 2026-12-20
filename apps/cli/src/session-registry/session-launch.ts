import { randomBytes, randomUUID } from "node:crypto";
import type { ClientCapabilities } from "@modelcontextprotocol/sdk/types.js";
import {
  classifyAppReference,
  invalidAppReferenceError,
  rejectBuiltinAppReference,
} from "../app-reference.js";
import type { PreparedRun } from "../daemon-client.js";
import {
  EmbedSessionError,
  IPAB_EMBED_CHANNEL_NAME,
  type EmbedAttachment,
  type EmbedSessionTargetSpec,
  type EphemeralSessionLifecycle,
} from "../daemon-embed-session.js";
import {
  MCP_APPS_EXTENSION_ID,
  MCP_APPS_MIME_TYPE,
} from "../daemon-mcp-shell.js";
import {
  normalizeAssetRootPath,
  normalizeRelativeAssetPath,
} from "../daemon-static-assets.js";
import { IPAB_STATIC_CHANNEL_NAME } from "../daemon-static-content.js";
import { HostError } from "../host-error.js";
import type {
  ContextRetentionHandler,
  KernelChannelEndpoint,
  KernelChannelHandler,
} from "../ipc.js";
import {
  classifyOpenDocumentTarget,
  formatSwarmOpenUri,
} from "../open-document-target.js";
import { isUuid } from "../session-note.js";
import type { RunRecord } from "../state.js";
import { startInProcessManagedApp } from "./managed-app.js";
import {
  extractToolResourceUri,
  inferReadOnly,
  summarizeToolsForInline,
  toAppToolSpec,
} from "./mcp-downstream.js";
import {
  SessionRegistryError,
  canonicalizeCid,
  effectiveManagedExitCode,
  formatError,
  isExternalInterruption,
  isGracefulManagedExit,
  isRecord,
  isSessionTerminal,
  isSessionUnavailable,
  withTimeout,
  type AppToolInlineSummary,
  type AppToolSpec,
  type AppViewSpec,
  type CapacitySlotLease,
  type DownstreamMcpClient,
  type HeartbeatCliSessionParams,
  type InternalSession,
  type ManagedDaemonApp,
  type ManagedDaemonAppExit,
  type RegisterCliChannelSessionParams,
  type RegisterCliSessionParams,
  type ResolvedOpenTarget,
  type SessionCloseRequestSignal,
  type SessionExecParams,
  type SessionMode,
  type SessionOpenParams,
  type SessionRegistryOptions,
  type SessionRunHost,
  type SessionStatus,
  type SessionStatusReason,
  type SessionSummary,
  type UnregisterCliSessionParams,
} from "./types.js";

export interface SessionLaunchHost {
  readonly sessions: Map<string, InternalSession>;
  readonly runHost: SessionRunHost | undefined;
  readonly startupTimeoutMs: number;
  readonly graceMs: number;
  readonly resolveTarget: (input: string) => Promise<string>;
  readonly startManagedAppFn:
    | ((
        prepared: PreparedRun,
        options: {
          readonly sessionId: string;
          readonly openBrowser?: boolean;
          readonly graceMs: number;
          readonly onDiagnostic: (text: string) => void;
          readonly retentionHandler?: ContextRetentionHandler;
        },
      ) => ManagedDaemonApp)
    | undefined;
  readonly createDownstreamClientFn: (
    url: string,
    capabilities: ClientCapabilities,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ) => Promise<DownstreamMcpClient>;
  readonly createDownstreamClientFromChannelFn: (
    endpoint: KernelChannelEndpoint,
    capabilities: ClientCapabilities,
    options: { readonly signal?: AbortSignal; readonly timeoutMs?: number },
  ) => Promise<DownstreamMcpClient>;
  readonly isProcessAlive: (pid: number) => boolean;
  readonly onDiagnostic: (text: string) => void;
  readonly getDaemonPortFn: (() => number | null) | undefined;
  readonly openBrowserUrlFn:
    ((url: string, kind?: "daemon-session" | "web-app") => void) | undefined;
  readonly resolveScopedTarget: SessionRegistryOptions["resolveScopedTarget"];
  readonly shuttingDown: boolean;
  lookupSession(idOrRunId: string): InternalSession | undefined;
  requireSession(id: string): InternalSession;
  setStatus(
    session: InternalSession,
    status: SessionStatus,
    code: SessionStatusReason["code"],
    source: SessionStatusReason["source"],
    error?: string | null,
    exit?: { code: number | null; signal: string | null },
  ): void;
  activateSession(session: InternalSession): boolean;
  promoteEphemeralSession(sessionId: string): void;
  nowMs(): number;
  isSessionEffectivelyForeground(
    session: InternalSession,
    now?: number,
  ): boolean;
  scheduleIdleTimer(session: InternalSession, overrideDelayMs?: number): void;
  acquireCapacitySlot(options?: {
    readonly resolvedAppCid?: string | null | undefined;
    readonly signal?: AbortSignal | undefined;
  }): Promise<CapacitySlotLease>;
  createSessionRetentionHandler(sessionId: string): ContextRetentionHandler;
  releaseSessionScope(session: InternalSession): void;
  disconnectSession(sessionId: string, reason: string): Promise<void>;
  drainPendingEmbedCleanups(): Promise<void>;
  emitSessionState(session: InternalSession): void;
  persist(): Promise<void>;
  toSummary(session: InternalSession): SessionSummary;
  modelVisibleTools(session: InternalSession): AppToolSpec[];
  getSessionBrowserHostPath(sessionId: string): string | null;
  revokeViewGrants(sessionId: string): void;
  ensureAppAssetsBundleResolved(session: InternalSession): Promise<void>;
  createEmbedChannel(sessionId: string): KernelChannelHandler;
  createStaticContentChannel(
    sessionId: string,
    runId: string | null,
  ): KernelChannelHandler;
  applyManagedAppExit(
    session: InternalSession,
    exit: ManagedDaemonAppExit,
  ): void;
}

export class SessionLaunchService {
  private readonly inFlightOpenByKey = new Map<
    string,
    {
      readonly promise: Promise<{
        readonly session: SessionSummary;
        readonly tools: AppToolInlineSummary[];
        readonly views: readonly AppViewSpec[];
        readonly reused: boolean;
      }>;
      readonly ownerSessionId: string | null;
      readonly attachWaiter?: (signal?: AbortSignal) => void;
    }
  >();

  private readonly inFlightSingletonByCid = new Map<
    string,
    {
      readonly promise: Promise<{
        readonly session: SessionSummary;
        readonly tools: AppToolInlineSummary[];
        readonly views: readonly AppViewSpec[];
      }>;
      readonly argv: readonly string[];
    }
  >();

  constructor(private readonly ctx: SessionLaunchHost) {}

  async reconcileCliRun(
    record: RunRecord,
    observation?: { signal: string | null; cancelled: boolean },
  ): Promise<void> {
    const changed: InternalSession[] = [];
    for (const session of this.ctx.sessions.values()) {
      if (
        session.origin !== "cli" ||
        session.runId !== record.id ||
        isSessionTerminal(session.status)
      )
        continue;
      const failed =
        record.status === "failed" ||
        (Boolean(observation?.signal) &&
          !observation?.cancelled &&
          !isExternalInterruption(
            record.appExitCode,
            observation?.signal ?? null,
          ));
      const cancelled = record.status === "cancelled";
      const shutdown = record.error?.message === "Daemon shutting down.";
      const interrupted =
        !shutdown &&
        !observation?.cancelled &&
        isExternalInterruption(record.appExitCode, observation?.signal ?? null);
      const nextStatus: SessionStatus =
        failed && !interrupted
          ? "crashed"
          : interrupted || (cancelled && !shutdown)
            ? "interrupted"
            : "finished";
      const signal = observation?.signal ?? null;
      const isCancelled = cancelled || observation?.cancelled === true;
      this.ctx.setStatus(
        session,
        nextStatus,
        shutdown
          ? "daemon_shutdown"
          : interrupted
            ? "external_interrupt"
            : failed
              ? "app_error"
              : cancelled
                ? "user_cancelled"
                : "completed",
        "cli_ack",
        failed || interrupted || (cancelled && !shutdown)
          ? (record.error?.message ??
              (cancelled && !shutdown
                ? "CLI session cancelled."
                : "App execution failed."))
          : null,
        { code: record.appExitCode, signal },
      );
      if (record.appExitCode !== null) {
        session.exitCode = record.appExitCode;
      }
      session.cliUnregisterOutcome = {
        exitCode: record.appExitCode ?? null,
        signal,
        cancelled: isCancelled,
        crashed: nextStatus === "crashed",
        outputCid: record.outputCid ?? null,
        error: record.error?.message ?? null,
      };
      session.outputCid = record.outputCid;
      session.saved = Boolean(record.outputCid);
      changed.push(session);
      for (const wake of session.cliCloseWaiters.splice(0)) wake();
    }
    await this.ctx.persist();
    for (const session of changed) this.ctx.emitSessionState(session);
  }

  async ensureDownstreamConnected(
    session: InternalSession,
  ): Promise<DownstreamMcpClient> {
    if (isSessionUnavailable(session.status)) {
      throw new SessionRegistryError(
        "SESSION_CLOSED",
        `Session "${session.sessionId}" is in status "${session.status}" and cannot connect to downstream MCP.`,
        { sessionId: session.sessionId, status: session.status },
      );
    }
    if (session.downstreamClient && session.toolsLoaded) {
      return session.downstreamClient;
    }
    if (session.connectingPromise) {
      return session.connectingPromise;
    }
    if (!session.mcpUrl && !session.channelEndpoint) {
      throw new SessionRegistryError(
        "SESSION_NO_MCP",
        `Session "${session.sessionId}" does not expose a downstream MCP endpoint.`,
        { sessionId: session.sessionId },
      );
    }

    const connectTask = (async (): Promise<DownstreamMcpClient> => {
      let client = session.downstreamClient;
      let createdHere = false;
      try {
        if (!client) {
          const capabilities: ClientCapabilities = {
            extensions: {
              [MCP_APPS_EXTENSION_ID]: {
                mimeTypes: [MCP_APPS_MIME_TYPE],
              },
            },
          };
          const channelEndpoint = session.channelEndpoint;
          client = await withTimeout(
            (signal) =>
              channelEndpoint
                ? this.ctx.createDownstreamClientFromChannelFn(
                    channelEndpoint,
                    capabilities,
                    {
                      signal,
                      timeoutMs: this.ctx.startupTimeoutMs,
                    },
                  )
                : this.ctx.createDownstreamClientFn(
                    session.mcpUrl!,
                    capabilities,
                    {
                      signal,
                      timeoutMs: this.ctx.startupTimeoutMs,
                    },
                  ),
            this.ctx.startupTimeoutMs,
            `Downstream MCP connect for session ${session.sessionId}`,
          );
          createdHere = true;
          if (isSessionUnavailable(session.status)) {
            throw new SessionRegistryError(
              "SESSION_CLOSED",
              `Session "${session.sessionId}" transitioned to "${session.status}" while connecting to downstream MCP.`,
              { sessionId: session.sessionId, status: session.status },
            );
          }
        }
        if (!session.toolsLoaded) {
          const [toolsRes, resourcesRes] = await withTimeout(
            (signal) =>
              Promise.all([
                client!.listTools({ signal }),
                client!.listResources({ signal }),
              ]),
            this.ctx.startupTimeoutMs,
            `Downstream MCP discovery for session ${session.sessionId}`,
          );
          if (isSessionUnavailable(session.status)) {
            throw new SessionRegistryError(
              "SESSION_CLOSED",
              `Session "${session.sessionId}" transitioned to "${session.status}" during downstream MCP discovery.`,
              { sessionId: session.sessionId, status: session.status },
            );
          }
          session.allTools = toolsRes.tools.map(toAppToolSpec);
          const viewsMap = new Map<string, AppViewSpec>();
          const declaredResources = new Set<string>();
          const invalidAssetRootViewUris = new Set<string>();
          for (const r of resourcesRes.resources) {
            declaredResources.add(r.uri);
            if (r.uri.startsWith("ui://")) {
              const uiMeta =
                isRecord(r._meta) && isRecord(r._meta.ui)
                  ? r._meta.ui
                  : undefined;
              const rawAssetEntry = uiMeta?.assetEntry;
              const assetEntry = normalizeRelativeAssetPath(rawAssetEntry);
              const rawAssetRoot = uiMeta?.assetRoot;
              const assetRoot = normalizeAssetRootPath(rawAssetRoot);
              if (rawAssetRoot !== undefined && assetRoot === null) {
                invalidAssetRootViewUris.add(r.uri);
              }
              viewsMap.set(r.uri, {
                uri: r.uri,
                name: r.name,
                ...(r.description !== undefined
                  ? { description: r.description }
                  : {}),
                ...(r.mimeType !== undefined ? { mimeType: r.mimeType } : {}),
                ...(assetRoot !== null ? { assetRoot } : {}),
                ...(assetEntry !== null ? { assetEntry } : {}),
              });
            }
          }
          for (const tool of toolsRes.tools) {
            const toolViewUri = extractToolResourceUri(tool);
            if (toolViewUri) {
              declaredResources.add(toolViewUri);
              if (!viewsMap.has(toolViewUri)) {
                viewsMap.set(toolViewUri, {
                  uri: toolViewUri,
                  name: tool.name,
                  mimeType: MCP_APPS_MIME_TYPE,
                });
              }
            }
          }
          this.ctx.revokeViewGrants(session.sessionId);
          session.views = [...viewsMap.values()];
          session.invalidAssetRootViewUris = invalidAssetRootViewUris;
          session.declaredResources = declaredResources;
          const primaryToolViewUri =
            session.allTools.find((t) => t.uiResourceUri !== undefined)
              ?.uiResourceUri ?? null;
          session.viewUri = primaryToolViewUri ?? session.views[0]?.uri ?? null;
          session.readOnly = inferReadOnly(session.allTools, session.mode);
          session.toolsLoaded = true;
        }
        await this.ctx.ensureAppAssetsBundleResolved(session);
        session.downstreamClient = client;
        return client;
      } catch (cause) {
        if (createdHere && client) {
          await client.close().catch(() => {});
        }
        throw cause;
      }
    })().finally(() => {
      if (session.connectingPromise === connectTask) {
        session.connectingPromise = undefined;
      }
    });

    session.connectingPromise = connectTask;
    return connectTask;
  }

  startManagedAppFor(
    prepared: PreparedRun,
    sessionId: string,
    openBrowser?: boolean,
  ): ManagedDaemonApp {
    const retentionHandler = this.ctx.createSessionRetentionHandler(sessionId);
    if (this.ctx.startManagedAppFn) {
      return this.ctx.startManagedAppFn(prepared, {
        sessionId,
        ...(openBrowser !== undefined ? { openBrowser } : {}),
        graceMs: this.ctx.graceMs,
        onDiagnostic: this.ctx.onDiagnostic,
        retentionHandler,
      });
    }
    if (!this.ctx.runHost) {
      throw new SessionRegistryError(
        "DAEMON_UNAVAILABLE",
        "SessionRegistry is not configured with a runHost.",
      );
    }
    const embedChannel = this.ctx.createEmbedChannel(sessionId);
    const staticChannel = this.ctx.createStaticContentChannel(
      sessionId,
      prepared.runId,
    );
    const extraChannels = new Map<string, KernelChannelHandler>([
      [IPAB_EMBED_CHANNEL_NAME, embedChannel],
      [IPAB_STATIC_CHANNEL_NAME, staticChannel],
    ]);
    const daemonPort = this.ctx.getDaemonPortFn?.() ?? null;
    return startInProcessManagedApp(this.ctx.runHost, prepared, {
      sessionId,
      ...(openBrowser !== undefined ? { openBrowser } : {}),
      daemonPort,
      graceMs: this.ctx.graceMs,
      onDiagnostic: this.ctx.onDiagnostic,
      extraChannels,
      retentionHandler,
    });
  }

  maybeOpenBrowserForSession(session: InternalSession): void {
    if (session.webUrl) {
      try {
        this.ctx.openBrowserUrlFn?.(session.webUrl, "web-app");
      } catch (cause) {
        this.ctx.onDiagnostic(
          `[session][${session.sessionId}] Failed to open browser URL: ${formatError(cause)}`,
        );
      }
      return;
    }
    if (session.channelEndpoint || session.mcpUrl) {
      const hostPath = this.ctx.getSessionBrowserHostPath(session.sessionId);
      const daemonPort = this.ctx.getDaemonPortFn?.() ?? null;
      if (hostPath && daemonPort && daemonPort > 0) {
        const browserUrl = `http://127.0.0.1:${daemonPort}${hostPath}`;
        try {
          this.ctx.openBrowserUrlFn?.(browserUrl, "daemon-session");
        } catch (cause) {
          this.ctx.onDiagnostic(
            `[session][${session.sessionId}] Failed to open browser host URL: ${formatError(cause)}`,
          );
        }
      }
    }
  }

  findReusableSession(
    reuseKey: string,
    eligible?: (id: string) => boolean,
  ): InternalSession | undefined {
    for (const s of this.ctx.sessions.values()) {
      if (s.mode !== "open") continue;
      if (s.reuseKey !== reuseKey) continue;
      if (eligible && !eligible(s.sessionId)) continue;
      if (s.status !== "active" && s.status !== "detached") continue;
      if (s.pid !== null && !this.ctx.isProcessAlive(s.pid)) continue;
      return s;
    }
    return undefined;
  }

  async resolveExecSingletonApp(params: SessionExecParams): Promise<{
    readonly cid: string;
    readonly singleton: boolean;
  } | null> {
    const classified = classifyAppReference(params.app);
    if (classified.kind === "builtin") {
      rejectBuiltinAppReference(classified.raw);
    }
    if (classified.kind === "invalid") {
      throw invalidAppReferenceError(classified.raw);
    }
    if (classified.kind === "explicit-local-path") {
      return null;
    }
    let resolved: string | null =
      classified.kind === "cid" || classified.kind === "ipfs-cid"
        ? classified.cid
        : null;
    if (!resolved && this.ctx.runHost?.resolveExecAppReference) {
      resolved = canonicalizeCid(
        await this.ctx.runHost.resolveExecAppReference({
          app: classified.raw,
          ...(params.appLocalFallbackPath !== undefined
            ? { appLocalFallbackPath: params.appLocalFallbackPath }
            : {}),
          ...(params.swarm !== undefined ? { swarm: params.swarm } : {}),
          ...(params.swarmExplicit !== undefined
            ? { swarmExplicit: params.swarmExplicit }
            : {}),
          ...(params.refresh !== undefined ? { refresh: params.refresh } : {}),
        }),
      );
    }
    if (!resolved) return null;
    return {
      cid: resolved,
      singleton:
        (await this.ctx.runHost?.readExecAppSessionPolicy?.(resolved)) ?? false,
    };
  }

  findReusableSingletonSession(cid: string): InternalSession | undefined {
    let selected: InternalSession | undefined;
    for (const session of this.ctx.sessions.values()) {
      if (
        session.mode !== "exec" ||
        session.origin !== "daemon" ||
        !session.owned ||
        (session.status !== "active" && session.status !== "detached") ||
        !session.appCid ||
        canonicalizeCid(session.appCid) !== cid ||
        (session.pid !== null && !this.ctx.isProcessAlive(session.pid))
      ) {
        continue;
      }
      if (
        !selected ||
        (session.status === "active" && selected.status !== "active") ||
        (session.status === selected.status &&
          (session.openedAt < selected.openedAt ||
            (session.openedAt === selected.openedAt &&
              session.sessionId < selected.sessionId)))
      ) {
        selected = session;
      }
    }
    return selected;
  }

  assertSingletonExecArgv(
    requested: readonly string[] | undefined,
    running: readonly string[] | undefined,
  ): void {
    if (
      requested?.length &&
      running !== undefined &&
      (requested.length !== running.length ||
        requested.some((arg, index) => arg !== running[index]))
    ) {
      throw new SessionRegistryError(
        "SESSION_ID_CONFLICT",
        "This singleton App already has an active session with different App arguments; close it explicitly before starting with new arguments.",
      );
    }
  }

  async attachReusableSession(
    session: InternalSession,
    options: {
      readonly viewportId?: string;
      readonly openBrowser?: boolean;
    },
  ): Promise<{
    readonly session: SessionSummary;
    readonly tools: AppToolInlineSummary[];
    readonly views: readonly AppViewSpec[];
    readonly reused: true;
  }> {
    let changed = false;
    this.ctx.promoteEphemeralSession(session.sessionId);
    const now = this.ctx.nowMs();
    if (options.viewportId) {
      session.attachedViewports.set(options.viewportId, now);
      session.hasEverAttachedClient = true;
      session.lifecycleEpoch += 1;
    }
    if (this.ctx.activateSession(session)) {
      changed = true;
    }
    session.updatedAt = new Date(now).toISOString();
    if (changed) {
      await this.ctx.persist();
      this.ctx.emitSessionState(session);
    }
    await this.ctx.ensureAppAssetsBundleResolved(session);
    if (options.openBrowser === true) {
      this.maybeOpenBrowserForSession(session);
    }
    return {
      session: this.ctx.toSummary(session),
      tools: summarizeToolsForInline(this.ctx.modelVisibleTools(session)),
      views: [...session.views],
      reused: true,
    };
  }

  async launchDaemonSession(
    mode: SessionMode,
    prepared: PreparedRun,
    meta: {
      readonly target: string | null;
      readonly swarm: string | null;
      readonly openBrowser?: boolean;
      readonly viewportId?: string;
      readonly reuseKey?: string | null;
      readonly targetBaseCid?: string | null;
      readonly ephemeralLifecycle?: EphemeralSessionLifecycle;
      readonly signal?: AbortSignal;
      readonly execArgv?: readonly string[];
    },
    reservedSlot?: CapacitySlotLease,
  ): Promise<{
    readonly session: SessionSummary;
    readonly tools: AppToolInlineSummary[];
    readonly views: readonly AppViewSpec[];
  }> {
    let localSlot: CapacitySlotLease | undefined;
    if (!reservedSlot) {
      localSlot = await this.ctx.acquireCapacitySlot({
        resolvedAppCid: prepared.appCid,
        signal: meta.signal,
      });
    }
    const effectiveSlot = reservedSlot ?? localSlot;
    const sessionId = prepared.runId.trim();
    if (!sessionId) {
      localSlot?.release();
      throw new SessionRegistryError(
        "VALIDATION_ERROR",
        "Prepared run is missing a canonical runId.",
      );
    }
    if (this.ctx.sessions.has(sessionId)) {
      localSlot?.release();
      throw new SessionRegistryError(
        "SESSION_ID_CONFLICT",
        `Session "${sessionId}" already exists in registry.`,
        { sessionId },
      );
    }
    const nowMs = this.ctx.nowMs();
    const now = new Date(nowMs).toISOString();
    const initialViewports = new Map<string, number>();
    if (meta.viewportId) {
      initialViewports.set(meta.viewportId, nowMs);
    }

    const session: InternalSession = {
      sessionId,
      uiToken: randomBytes(32).toString("hex"),
      mode,
      origin: "daemon",
      status: "starting",
      target: meta.target,
      swarm: meta.swarm,
      bundleCid: prepared.targetCid ?? null,
      appCid: prepared.appCid,
      assetsBundleCids: [],
      primaryAssetsBundleCid: null,
      resolvedAssetBundles: new Map(),
      inlineAssetViews: new Map(),
      assetsBundleResolvedRoots: new Set(),
      invalidAssetRootViewUris: new Set(),
      assetsBundleResolvedForAppCid: null,
      runId: prepared.runId,
      readOnly: false,
      webUrl: null,
      mcpUrl: null,
      viewUri: null,
      pid: null,
      revision: null,
      checkpoints: [],
      openedAt: now,
      updatedAt: now,
      allTools: [],
      views: [],
      declaredResources: new Set<string>(),
      supportsOpenSave: mode === "open",
      toolsLoaded: false,
      attachedViewports: initialViewports,
      attachedBrowserClients: new Set<string>(),
      embeddedViewports: new Map<string, EmbedAttachment>(),
      childEmbedIds: new Set<string>(),
      ephemeralLifecycle: meta.ephemeralLifecycle ?? { kind: "managed" },
      openedAtMs: nowMs,
      hasEverAttachedClient: Boolean(meta.viewportId),
      lastActivityAt: nowMs,
      detachedAt: null,
      backgroundRetention: null,
      lifecycleEpoch: 0,
      userCloseRequested: false,
      lastUserCloseEpoch: -1,
      userCloseInFlightCount: 0,
      reclaimInProgress: false,
      usedConsoleReservedSlot: effectiveSlot?.consoleReserved === true,
      lastMemorySample: null,
      pendingKillReasonCode: null,
      pendingKillError: null,
      confirmedCid: prepared.targetCid ?? null,
      dirty: false,
      pendingDraft: null,
      cliCapabilities: new Set<string>(),
      cliAckWaiters: [],
      cliCloseWaiters: [],
      reuseKey: meta.reuseKey ?? null,
      ...(meta.execArgv !== undefined ? { execArgv: meta.execArgv } : {}),
      targetBaseCid:
        meta.targetBaseCid ?? prepared.openTarget?.initialCid ?? null,
      eventSeq: 0,
      eventListeners: new Set(),
      exitCode: null,
      exitWaiters: new Set(),
    };
    let resolveStartup!: () => void;
    const startupPromise = new Promise<void>((resolve) => {
      resolveStartup = resolve;
    });
    session.startupPromise = startupPromise;

    effectiveSlot?.release();
    this.ctx.sessions.set(sessionId, session);
    await this.ctx.persist();

    let managedApp: ManagedDaemonApp | undefined;
    try {
      managedApp = this.startManagedAppFor(
        prepared,
        sessionId,
        meta.openBrowser,
      );
      session.managedApp = managedApp;
      session.owned = true;
      session.pid = managedApp.pid;

      void managedApp.processExited.then((procExit) => {
        session.settledProcessExit = procExit;
      });
      void managedApp.exited.then((exit) => {
        session.settledExit = exit;
        if (
          session.closingPromise === undefined &&
          session.status !== "starting" &&
          !isSessionTerminal(session.status)
        ) {
          this.ctx.applyManagedAppExit(session, exit);
        }
      });

      const readyResult = await withTimeout(
        () => managedApp!.ready,
        this.ctx.startupTimeoutMs,
        `Starting ${mode} app for session ${sessionId}`,
        meta.signal,
      );
      meta.signal?.throwIfAborted();
      if ("kind" in readyResult && readyResult.kind === "exited") {
        // Non-MCP batch exec App finished before opening an MCP channel.
        const exit = await managedApp.exited;
        session.settledExit = exit;
        if (!isSessionTerminal(session.status)) {
          session.exitCode = exit.exitCode;
          session.outputCid = exit.outputCid ?? null;
          session.saved = false;
          if (exit.cancelled) {
            this.ctx.setStatus(
              session,
              "finished",
              "user_cancelled",
              "daemon",
              null,
              exit,
            );
          } else if (isGracefulManagedExit(exit)) {
            this.ctx.setStatus(
              session,
              "finished",
              "completed",
              "app_exit",
              null,
              exit,
            );
          } else if (isExternalInterruption(exit.code, exit.signal)) {
            this.ctx.setStatus(
              session,
              "interrupted",
              "external_interrupt",
              "app_exit",
              exit.error ?? "App execution was interrupted.",
              exit,
            );
          } else {
            this.ctx.setStatus(
              session,
              "crashed",
              "app_error",
              "app_exit",
              exit.error ??
                `App process exited with code ${String(exit.exitCode)}${exit.signal ? ` (signal=${exit.signal})` : ""}.`,
              { code: effectiveManagedExitCode(exit), signal: exit.signal },
            );
          }
          session.exitCode = exit.exitCode;
          session.updatedAt = new Date().toISOString();
          await this.ctx.persist();
          this.ctx.emitSessionState(session);
        }
        return {
          session: this.ctx.toSummary(session),
          tools: [],
          views: [],
        };
      }
      if ("kind" in readyResult) {
        session.webUrl = null;
        session.mcpUrl = null;
        session.channelEndpoint = readyResult.endpoint;
        if (
          isRecord(readyResult.metadata) &&
          isRecord(readyResult.metadata.lifecycle) &&
          readyResult.metadata.lifecycle.kind === "open-v1"
        ) {
          session.supportsOpenSave = true;
        }
        session.unsubChannelClose = readyResult.endpoint.onClose(() => {
          if (session.status === "active" || session.status === "detached") {
            void this.ctx
              .disconnectSession(sessionId, "App channel disconnected.")
              .catch((cause: unknown) => {
                this.ctx.onDiagnostic(
                  `[session][${sessionId}] ${formatError(cause)}`,
                );
              });
          }
        });
        await this.ensureDownstreamConnected(session);
      } else {
        session.webUrl = readyResult.interfaces.web?.url ?? null;
        session.mcpUrl = readyResult.interfaces.mcp?.url ?? null;
        if (readyResult.bundleCid) session.bundleCid = readyResult.bundleCid;
        if (readyResult.appCid) session.appCid = readyResult.appCid;

        if (session.mcpUrl) {
          await this.ensureDownstreamConnected(session);
        }
      }

      await this.ctx.ensureAppAssetsBundleResolved(session);
      if (session.settledExit && !isSessionTerminal(session.status)) {
        this.ctx.applyManagedAppExit(session, session.settledExit);
      } else if (
        session.status === "starting" &&
        session.pendingKillReasonCode === null
      ) {
        const activeNow = this.ctx.nowMs();
        session.status = "active";
        session.lastActivityAt = activeNow;
        session.updatedAt = new Date(activeNow).toISOString();
        if (!this.ctx.isSessionEffectivelyForeground(session, activeNow)) {
          this.ctx.scheduleIdleTimer(session);
        }
        await this.ctx.persist();
        this.ctx.emitSessionState(session);
      }

      if (meta.openBrowser === true) {
        this.maybeOpenBrowserForSession(session);
      }

      return {
        session: this.ctx.toSummary(session),
        tools: summarizeToolsForInline(this.ctx.modelVisibleTools(session)),
        views: [...session.views],
      };
    } catch (cause) {
      const takenOverByCloseOrKill =
        session.closingPromise !== undefined ||
        session.pendingKillReasonCode !== null ||
        session.status !== "starting";
      if (!takenOverByCloseOrKill) {
        session.unsubChannelClose?.();
        session.unsubChannelClose = undefined;
        session.channelEndpoint = undefined;
        const client = session.downstreamClient;
        session.downstreamClient = undefined;
        await client?.close().catch(() => {});
        if (managedApp) {
          await managedApp
            .close({ cancel: true, reason: formatError(cause) })
            .catch(() => {});
        } else if (this.ctx.runHost) {
          await this.ctx.runHost
            .cancelRun(prepared.runId, {
              exitCode: 1,
              reason: formatError(cause),
            })
            .catch(() => {});
        }
        this.ctx.releaseSessionScope(session);
        this.ctx.sessions.delete(sessionId);
        await this.ctx.persist();
      }
      throw cause;
    } finally {
      session.startupPromise = undefined;
      resolveStartup();
    }
  }

  async openSession(
    params: SessionOpenParams,
    viewportId?: string,
  ): Promise<{
    readonly session: SessionSummary;
    readonly tools: AppToolInlineSummary[];
    readonly views: readonly AppViewSpec[];
    readonly reused: boolean;
  }> {
    if (!this.ctx.runHost) {
      throw new SessionRegistryError(
        "DAEMON_UNAVAILABLE",
        "SessionRegistry is not configured with a runHost.",
      );
    }

    const effectiveSwarmExplicit =
      params.swarmExplicit ?? params.swarm !== undefined;
    const classifiedTarget = classifyOpenDocumentTarget(params.target, {
      swarmExplicit: effectiveSwarmExplicit,
    });
    let resolvedTarget: string;
    switch (classifiedTarget.kind) {
      case "swarm-uri":
        resolvedTarget = formatSwarmOpenUri(
          classifiedTarget.swarm ?? "",
          classifiedTarget.path,
        );
        break;
      case "swarm-relative":
        resolvedTarget = formatSwarmOpenUri("", classifiedTarget.path);
        break;
      case "cid":
        resolvedTarget = classifiedTarget.cid;
        break;
      case "builtin":
        resolvedTarget = classifiedTarget.uri;
        break;
      case "explicit-local-path":
      case "ambiguous-root-path":
      case "relative-local-path":
        resolvedTarget = await this.ctx.resolveTarget(params.target);
        break;
    }
    const rawApp = params.app;

    let preResolved: ResolvedOpenTarget | undefined;
    if (this.ctx.runHost.resolveOpenTarget) {
      preResolved = await this.ctx.runHost.resolveOpenTarget({
        target: resolvedTarget,
        ...(params.swarm !== undefined ? { swarm: params.swarm } : {}),
        ...(params.swarmExplicit !== undefined
          ? { swarmExplicit: params.swarmExplicit }
          : {}),
        ...(rawApp !== undefined ? { appCid: rawApp } : {}),
        ...(params.appLocalFallbackPath !== undefined
          ? { appLocalFallbackPath: params.appLocalFallbackPath }
          : {}),
        ...(params.refresh !== undefined ? { refresh: params.refresh } : {}),
        ...(params.raw !== undefined ? { raw: params.raw } : {}),
      });
    }

    const reuseKey = preResolved?.reuseKey ?? null;

    // 1. Check reusable active/detached session & in-flight coalescing unless newSession is true.
    if (!params.newSession && reuseKey !== null) {
      const existing = this.findReusableSession(reuseKey);
      if (existing) {
        return await this.attachReusableSession(existing, {
          ...(viewportId !== undefined ? { viewportId } : {}),
          ...(params.openBrowser !== undefined
            ? { openBrowser: params.openBrowser }
            : {}),
        });
      }

      const inFlight = this.inFlightOpenByKey.get(reuseKey);
      if (inFlight) {
        inFlight.attachWaiter?.();
        const created = await inFlight.promise;
        const targetSession = this.ctx.sessions.get(created.session.sessionId);
        if (
          targetSession &&
          targetSession.mode === "open" &&
          (targetSession.status === "active" ||
            targetSession.status === "detached") &&
          (targetSession.pid === null ||
            this.ctx.isProcessAlive(targetSession.pid))
        ) {
          return await this.attachReusableSession(targetSession, {
            ...(viewportId !== undefined ? { viewportId } : {}),
            ...(params.openBrowser !== undefined
              ? { openBrowser: params.openBrowser }
              : {}),
          });
        }
      }
    }

    const launchTask = (async (): Promise<{
      readonly session: SessionSummary;
      readonly tools: AppToolInlineSummary[];
      readonly views: readonly AppViewSpec[];
      readonly reused: boolean;
    }> => {
      let slot: CapacitySlotLease | undefined;
      let prepared: PreparedRun | undefined;
      let handedOff = false;
      try {
        slot = await this.ctx.acquireCapacitySlot({
          resolvedAppCid: preResolved?.appCid ?? rawApp,
        });
        prepared = await this.ctx.runHost!.prepareRun({
          origin: "open",
          target: preResolved?.normalizedTarget ?? resolvedTarget,
          ...(params.swarm !== undefined ? { swarm: params.swarm } : {}),
          ...(params.swarmExplicit !== undefined
            ? { swarmExplicit: params.swarmExplicit }
            : {}),
          ...(rawApp !== undefined ? { appCid: rawApp } : {}),
          ...(params.appLocalFallbackPath !== undefined
            ? { appLocalFallbackPath: params.appLocalFallbackPath }
            : {}),
          ...(params.refresh !== undefined ? { refresh: params.refresh } : {}),
          ...(params.raw !== undefined ? { raw: params.raw } : {}),
          ...(params.log !== undefined ? { log: params.log } : {}),
          ...(preResolved !== undefined ? { preResolved } : {}),
          history: true,
          retain: true,
        });
        handedOff = true;
        const launched = await this.launchDaemonSession(
          "open",
          prepared,
          {
            target: preResolved?.targetLabel ?? params.target,
            swarm: preResolved?.swarmUrl ?? params.swarm ?? null,
            reuseKey,
            targetBaseCid:
              preResolved?.openTarget?.initialCid ??
              prepared.openTarget?.initialCid ??
              null,
            ...(params.openBrowser !== undefined
              ? { openBrowser: params.openBrowser }
              : {}),
            ...(viewportId !== undefined ? { viewportId } : {}),
          },
          slot,
        );
        return { ...launched, reused: false };
      } catch (cause) {
        if (prepared && !handedOff) {
          await this.ctx
            .runHost!.cancelRun(prepared.runId, {
              exitCode: 1,
              reason: formatError(cause),
            })
            .catch(() => {});
        }
        throw cause;
      } finally {
        slot?.release();
      }
    })();

    if (!params.newSession && reuseKey !== null) {
      const entry = { promise: launchTask, ownerSessionId: null };
      this.inFlightOpenByKey.set(reuseKey, entry);
      void launchTask
        .finally(() => {
          if (this.inFlightOpenByKey.get(reuseKey) === entry) {
            this.inFlightOpenByKey.delete(reuseKey);
          }
        })
        .catch(() => {});
    }

    return await launchTask;
  }

  async execSession(
    params: SessionExecParams,
    viewportId?: string,
  ): Promise<{
    readonly session: SessionSummary;
    readonly tools: AppToolInlineSummary[];
    readonly views: readonly AppViewSpec[];
    readonly reused: boolean;
  }> {
    if (!this.ctx.runHost) {
      throw new SessionRegistryError(
        "DAEMON_UNAVAILABLE",
        "SessionRegistry is not configured with a runHost.",
      );
    }
    const singletonApp = await this.resolveExecSingletonApp(params);
    const attach = async (result: {
      readonly session: SessionSummary;
      readonly tools: AppToolInlineSummary[];
      readonly views: readonly AppViewSpec[];
    }) => {
      const session = this.ctx.sessions.get(result.session.sessionId);
      if (
        session &&
        (session.status === "active" || session.status === "detached")
      ) {
        return this.attachReusableSession(session, {
          ...(viewportId !== undefined ? { viewportId } : {}),
          ...(params.openBrowser !== undefined
            ? { openBrowser: params.openBrowser }
            : {}),
        });
      }
      return { ...result, reused: true };
    };
    if (singletonApp?.singleton) {
      const existing = this.findReusableSingletonSession(singletonApp.cid);
      if (existing) {
        this.assertSingletonExecArgv(params.argv, existing.execArgv);
        return attach({
          session: this.ctx.toSummary(existing),
          tools: summarizeToolsForInline(this.ctx.modelVisibleTools(existing)),
          views: [...existing.views],
        });
      }
      const inFlight = this.inFlightSingletonByCid.get(singletonApp.cid);
      if (inFlight) {
        this.assertSingletonExecArgv(params.argv, inFlight.argv);
        return attach(await inFlight.promise);
      }
    }
    const launch = async () => {
      let slot: CapacitySlotLease | undefined;
      let prepared: PreparedRun | undefined;
      let handedOff = false;
      try {
        const resolvedApp = singletonApp ? singletonApp.cid : params.app.trim();
        slot = await this.ctx.acquireCapacitySlot({
          resolvedAppCid: resolvedApp,
        });
        prepared = await this.ctx.runHost!.prepareRun({
          origin: "exec",
          appCid: resolvedApp,
          ...(params.appLocalFallbackPath !== undefined
            ? { appLocalFallbackPath: params.appLocalFallbackPath }
            : {}),
          ...(params.swarm !== undefined ? { swarm: params.swarm } : {}),
          ...(params.swarmExplicit !== undefined
            ? { swarmExplicit: params.swarmExplicit }
            : {}),
          ...(params.argv !== undefined ? { argv: params.argv } : {}),
          ...(params.refresh !== undefined ? { refresh: params.refresh } : {}),
          ...(params.log !== undefined ? { log: params.log } : {}),
          history: true,
          retain: true,
        });
        handedOff = true;
        return await this.launchDaemonSession(
          "exec",
          prepared,
          {
            target: null,
            swarm: params.swarm ?? null,
            reuseKey: null,
            targetBaseCid: null,
            ...(singletonApp?.singleton
              ? { execArgv: [...(params.argv ?? [])] }
              : {}),
            ...(params.openBrowser !== undefined
              ? { openBrowser: params.openBrowser }
              : {}),
            ...(viewportId !== undefined ? { viewportId } : {}),
          },
          slot,
        );
      } catch (cause) {
        if (prepared && !handedOff) {
          await this.ctx
            .runHost!.cancelRun(prepared.runId, {
              exitCode: 1,
              reason: formatError(cause),
            })
            .catch(() => {});
        }
        throw cause;
      } finally {
        slot?.release();
      }
    };
    if (!singletonApp?.singleton) return { ...(await launch()), reused: false };
    const entry = { promise: launch(), argv: [...(params.argv ?? [])] };
    this.inFlightSingletonByCid.set(singletonApp.cid, entry);
    try {
      return { ...(await entry.promise), reused: false };
    } finally {
      if (this.inFlightSingletonByCid.get(singletonApp.cid) === entry) {
        this.inFlightSingletonByCid.delete(singletonApp.cid);
      }
    }
  }

  async reserveCliEmbedParent(
    params: RegisterCliSessionParams & { runId: string },
  ): Promise<void> {
    const existing = this.ctx.sessions.get(params.runId);
    if (existing) {
      if (
        existing.runId !== params.runId ||
        existing.origin !== "cli" ||
        existing.appCid !== params.appCid ||
        !existing.owned
      )
        throw new EmbedSessionError(
          "EMBED_FORBIDDEN",
          "Run has no eligible CLI parent.",
        );
      return;
    }
    await this.registerCliSession(params, true);
  }

  async registerCliSession(
    params: RegisterCliSessionParams,
    reservation = false,
  ): Promise<SessionSummary> {
    const runId =
      typeof params.runId === "string" && params.runId.trim().length > 0
        ? params.runId.trim()
        : null;
    const explicitSessionId =
      typeof params.sessionId === "string" && params.sessionId.trim().length > 0
        ? params.sessionId.trim()
        : null;
    let sessionId: string;
    if (runId !== null) {
      if (explicitSessionId !== null && explicitSessionId !== runId) {
        throw new SessionRegistryError(
          "VALIDATION_ERROR",
          `Explicit sessionId "${explicitSessionId}" does not match runId "${runId}".`,
          { sessionId: explicitSessionId, runId },
          2,
        );
      }
      sessionId = runId;
    } else if (explicitSessionId !== null) {
      if (!isUuid(explicitSessionId)) {
        throw new SessionRegistryError(
          "VALIDATION_ERROR",
          `Field "sessionId" must be a valid UUID when "runId" is not provided.`,
          { sessionId: explicitSessionId },
          2,
        );
      }
      sessionId = explicitSessionId;
    } else {
      sessionId = randomUUID();
    }
    const reserved = this.ctx.sessions.get(sessionId);
    if (
      reserved?.embedReservation &&
      runId &&
      reserved.runId === runId &&
      reserved.mode === params.mode &&
      reserved.owned &&
      !reservation
    ) {
      delete reserved.embedReservation;
      reserved.mcpUrl = params.mcpUrl ?? null;
      reserved.webUrl = params.webUrl ?? null;
      reserved.pid = params.pid ?? null;
      for (const cap of params.capabilities ?? [])
        reserved.cliCapabilities.add(cap);
      if (reserved.mcpUrl) await this.ensureDownstreamConnected(reserved);
      await this.ctx.persist();
      return this.ctx.toSummary(reserved);
    }
    if (this.ctx.sessions.has(sessionId)) {
      throw new SessionRegistryError(
        "SESSION_ID_CONFLICT",
        `Session "${sessionId}" already exists in registry.`,
        { sessionId },
      );
    }
    const slot = await this.ctx.acquireCapacitySlot({
      resolvedAppCid: params.appCid ?? undefined,
    });
    try {
      if (this.ctx.sessions.has(sessionId)) {
        throw new SessionRegistryError(
          "SESSION_ID_CONFLICT",
          `Session "${sessionId}" already exists in registry.`,
          { sessionId },
        );
      }
      const nowMs = this.ctx.nowMs();
      const now = new Date(nowMs).toISOString();

      const session: InternalSession = {
        sessionId,
        uiToken: randomBytes(32).toString("hex"),
        mode: params.mode,
        origin: "cli",
        status: "active",
        owned: true,
        embedReservation: reservation,
        target: params.target ?? null,
        swarm: null,
        bundleCid: params.bundleCid ?? null,
        appCid: params.appCid ?? null,
        assetsBundleCids: [],
        primaryAssetsBundleCid: null,
        resolvedAssetBundles: new Map(),
        inlineAssetViews: new Map(),
        assetsBundleResolvedRoots: new Set(),
        invalidAssetRootViewUris: new Set(),
        assetsBundleResolvedForAppCid: null,
        runId,
        readOnly: params.readOnly ?? params.mode === "exec",
        webUrl: params.webUrl ?? null,
        mcpUrl: params.mcpUrl ?? null,
        viewUri: null,
        pid: params.pid ?? null,
        revision: params.revision ?? null,
        checkpoints: [],
        openedAt: now,
        updatedAt: now,
        allTools: [],
        views: [],
        declaredResources: new Set<string>(),
        supportsOpenSave: params.mode === "open",
        toolsLoaded: false,
        attachedViewports: new Map<string, number>(),
        attachedBrowserClients: new Set<string>(),
        embeddedViewports: new Map<string, EmbedAttachment>(),
        childEmbedIds: new Set<string>(),
        ephemeralLifecycle: { kind: "managed" },
        openedAtMs: nowMs,
        hasEverAttachedClient: false,
        lastActivityAt: nowMs,
        detachedAt: null,
        backgroundRetention: null,
        lifecycleEpoch: 0,
        userCloseRequested: false,
        lastUserCloseEpoch: -1,
        userCloseInFlightCount: 0,
        reclaimInProgress: false,
        usedConsoleReservedSlot: slot.consoleReserved,
        lastMemorySample: null,
        pendingKillReasonCode: null,
        pendingKillError: null,
        confirmedCid: params.bundleCid ?? null,
        dirty: false,
        pendingDraft: null,
        cliCapabilities: new Set<string>(params.capabilities ?? []),
        cliAckWaiters: [],
        cliCloseWaiters: [],
        reuseKey: null,
        targetBaseCid: null,
        eventSeq: 0,
        eventListeners: new Set(),
        exitCode: null,
        exitWaiters: new Set(),
      };
      this.ctx.sessions.set(sessionId, session);
      slot.release();
      if (session.mcpUrl) {
        await this.ensureDownstreamConnected(session).catch(
          (cause: unknown) => {
            this.ctx.onDiagnostic(
              `[session][${sessionId}] Deferred downstream MCP discovery: ${formatError(cause)}`,
            );
          },
        );
      }
      await this.ctx.ensureAppAssetsBundleResolved(session);
      await this.ctx.persist();
      return this.ctx.toSummary(session);
    } finally {
      slot.release();
    }
  }

  async registerCliChannelSession(
    params: RegisterCliChannelSessionParams,
  ): Promise<{
    readonly session: SessionSummary;
    readonly browserHostPath: string | null;
  }> {
    if (this.ctx.shuttingDown) {
      throw new SessionRegistryError(
        "DAEMON_SHUTTING_DOWN",
        "Daemon is shutting down; retry after it restarts.",
      );
    }
    const runId = params.runId.trim();
    if (!runId) {
      throw new SessionRegistryError(
        "VALIDATION_ERROR",
        'Field "runId" is required for CLI channel session registration.',
        {},
        2,
      );
    }
    const explicitSessionId =
      typeof params.sessionId === "string" && params.sessionId.trim().length > 0
        ? params.sessionId.trim()
        : null;
    if (explicitSessionId !== null && explicitSessionId !== runId) {
      throw new SessionRegistryError(
        "VALIDATION_ERROR",
        `Explicit sessionId "${explicitSessionId}" does not match runId "${runId}".`,
        { sessionId: explicitSessionId, runId },
        2,
      );
    }
    const sessionId = runId;
    const existing = this.ctx.sessions.get(sessionId);
    if (existing) {
      const isEligibleForReconnect = (candidate: InternalSession): boolean =>
        candidate.origin === "cli" &&
        candidate.runId === runId &&
        (candidate.status === "disconnected" ||
          (candidate.status === "active" &&
            Boolean(candidate.embedReservation) &&
            candidate.mode === params.mode)) &&
        (!candidate.channelEndpoint || candidate.channelEndpoint.closed);

      if (isEligibleForReconnect(existing)) {
        let reconnectSlot: CapacitySlotLease | undefined;
        if (!existing.owned) {
          reconnectSlot = await this.ctx.acquireCapacitySlot({
            resolvedAppCid: existing.appCid ?? params.appCid ?? undefined,
          });
        }
        try {
          if (reconnectSlot) {
            if (this.ctx.sessions.get(sessionId) !== existing) {
              throw new SessionRegistryError(
                "SESSION_NOT_FOUND",
                `Session "${sessionId}" no longer exists in registry.`,
                { sessionId },
              );
            }
            if (existing.owned || !isEligibleForReconnect(existing)) {
              throw new SessionRegistryError(
                "SESSION_ID_CONFLICT",
                `Session "${sessionId}" is no longer eligible for unowned reconnect.`,
                { sessionId },
              );
            }
          }
          const now = new Date(this.ctx.nowMs()).toISOString();
          existing.unsubChannelClose?.();
          delete existing.embedReservation;
          existing.pid = params.pid ?? existing.pid;
          for (const cap of params.capabilities ?? [])
            existing.cliCapabilities.add(cap);
          if (
            isRecord(params.metadata) &&
            isRecord(params.metadata.lifecycle) &&
            params.metadata.lifecycle.kind === "open-v1"
          )
            existing.supportsOpenSave = true;
          existing.channelEndpoint = params.channelEndpoint;
          existing.downstreamClient = undefined;
          existing.toolsLoaded = false;
          existing.status = "active";
          existing.owned = true;
          if (reconnectSlot) {
            existing.usedConsoleReservedSlot = reconnectSlot.consoleReserved;
          }
          delete existing.reason;
          existing.error = null;
          existing.exitCode = null;
          existing.updatedAt = now;
          reconnectSlot?.release();
          existing.unsubChannelClose = params.channelEndpoint.onClose(() => {
            if (
              existing.status === "active" ||
              existing.status === "detached"
            ) {
              void this.ctx
                .disconnectSession(
                  sessionId,
                  "CLI channel stream disconnected.",
                )
                .catch((cause: unknown) => {
                  this.ctx.onDiagnostic(
                    `[session][${sessionId}] ${formatError(cause)}`,
                  );
                });
            }
          });
          await this.ctx.ensureAppAssetsBundleResolved(existing);
          await this.ctx.persist();
          this.ctx.emitSessionState(existing);
          return {
            session: this.ctx.toSummary(existing),
            browserHostPath: this.ctx.getSessionBrowserHostPath(sessionId),
          };
        } finally {
          reconnectSlot?.release();
        }
      }
      throw new SessionRegistryError(
        "SESSION_ID_CONFLICT",
        `Session "${sessionId}" already exists in registry.`,
        { sessionId },
      );
    }
    const slot = await this.ctx.acquireCapacitySlot({
      resolvedAppCid: params.appCid ?? undefined,
    });
    try {
      if (this.ctx.sessions.has(sessionId)) {
        throw new SessionRegistryError(
          "SESSION_ID_CONFLICT",
          `Session "${sessionId}" already exists in registry.`,
          { sessionId },
        );
      }
      const nowMs = this.ctx.nowMs();
      const now = new Date(nowMs).toISOString();
      const hasOpenV1Lifecycle =
        isRecord(params.metadata) &&
        isRecord(params.metadata.lifecycle) &&
        params.metadata.lifecycle.kind === "open-v1";

      const session: InternalSession = {
        sessionId,
        uiToken: randomBytes(32).toString("hex"),
        mode: params.mode,
        origin: "cli",
        status: "active",
        target: params.target ?? null,
        swarm: null,
        bundleCid: params.bundleCid ?? null,
        appCid: params.appCid ?? null,
        assetsBundleCids: [],
        primaryAssetsBundleCid: null,
        resolvedAssetBundles: new Map(),
        inlineAssetViews: new Map(),
        assetsBundleResolvedRoots: new Set(),
        invalidAssetRootViewUris: new Set(),
        assetsBundleResolvedForAppCid: null,
        runId,
        readOnly: params.readOnly ?? params.mode === "exec",
        webUrl: null,
        mcpUrl: null,
        channelEndpoint: params.channelEndpoint,
        viewUri: null,
        pid: params.pid ?? null,
        revision: null,
        checkpoints: [],
        openedAt: now,
        updatedAt: now,
        allTools: [],
        views: [],
        declaredResources: new Set<string>(),
        supportsOpenSave: params.mode === "open" || hasOpenV1Lifecycle,
        toolsLoaded: false,
        attachedViewports: new Map<string, number>(),
        attachedBrowserClients: new Set<string>(),
        embeddedViewports: new Map<string, EmbedAttachment>(),
        childEmbedIds: new Set<string>(),
        ephemeralLifecycle: { kind: "managed" },
        openedAtMs: nowMs,
        hasEverAttachedClient: false,
        lastActivityAt: nowMs,
        detachedAt: null,
        backgroundRetention: null,
        lifecycleEpoch: 0,
        userCloseRequested: false,
        lastUserCloseEpoch: -1,
        userCloseInFlightCount: 0,
        reclaimInProgress: false,
        usedConsoleReservedSlot: slot.consoleReserved,
        lastMemorySample: null,
        pendingKillReasonCode: null,
        pendingKillError: null,
        confirmedCid: params.bundleCid ?? null,
        dirty: false,
        pendingDraft: null,
        cliCapabilities: new Set<string>(params.capabilities ?? []),
        cliAckWaiters: [],
        cliCloseWaiters: [],
        reuseKey: null,
        targetBaseCid: null,
        eventSeq: 0,
        eventListeners: new Set(),
        exitCode: null,
        exitWaiters: new Set(),
      };
      session.unsubChannelClose = params.channelEndpoint.onClose(() => {
        if (session.status === "active" || session.status === "detached") {
          void this.ctx
            .disconnectSession(sessionId, "CLI channel stream disconnected.")
            .catch((cause: unknown) => {
              this.ctx.onDiagnostic(
                `[session][${sessionId}] ${formatError(cause)}`,
              );
            });
        }
      });
      this.ctx.sessions.set(sessionId, session);
      session.owned = true;
      slot.release();
      await this.ctx.ensureAppAssetsBundleResolved(session);
      await this.ctx.persist();
      return {
        session: this.ctx.toSummary(session),
        browserHostPath: this.ctx.getSessionBrowserHostPath(sessionId),
      };
    } finally {
      slot.release();
    }
  }

  async ensureSessionReady(sessionId: string): Promise<void> {
    const session = this.ctx.lookupSession(sessionId);
    if (!session) return;
    if (session.status !== "active" && session.status !== "detached") return;
    await this.ctx.ensureAppAssetsBundleResolved(session);
    if (session.toolsLoaded) return;
    if (!session.channelEndpoint && !session.mcpUrl) return;
    await this.ensureDownstreamConnected(session);
  }

  async heartbeatCliSession(
    sessionId: string,
    params: HeartbeatCliSessionParams = {},
  ): Promise<{
    readonly ok: true;
    readonly status: SessionStatus;
    readonly closeRequest: SessionCloseRequestSignal | null;
    readonly cancelRequestId?: string | null;
  }> {
    const session = this.ctx.requireSession(sessionId);
    session.updatedAt = new Date().toISOString();
    let durableChanged = false;
    if (params.revision !== undefined && params.revision !== session.revision) {
      session.revision = params.revision;
      durableChanged = true;
    }
    if (params.webUrl !== undefined && params.webUrl !== session.webUrl) {
      session.webUrl = params.webUrl;
      durableChanged = true;
    }
    if (params.mcpUrl !== undefined && params.mcpUrl !== session.mcpUrl) {
      session.mcpUrl = params.mcpUrl;
      durableChanged = true;
    }
    if (params.checkpoint) {
      session.checkpoints.push({
        bundleCid: params.checkpoint.bundleCid,
        revision: params.checkpoint.revision,
        createdAt: session.updatedAt,
      });
      durableChanged = true;
    }
    if (
      params.shutdownAck &&
      session.pendingCloseRequest?.requestId === params.shutdownAck.requestId
    ) {
      session.cliShutdownAck = params.shutdownAck;
      durableChanged = true;
      if (
        params.shutdownAck.decision === "rejected" ||
        (params.shutdownAck.decision === "unhandled" &&
          params.shutdownAck.code === "LEGACY_NON_MCP_NO_CHANNEL")
      ) {
        session.pendingCloseRequest = undefined;
      }
      const ackWaiters = session.cliAckWaiters.splice(0);
      for (const wake of ackWaiters) wake(params.shutdownAck);
    }
    const cancelRequestId = session.pendingCancelRequestId ?? null;
    if (session.pendingCancelRequestId !== undefined) {
      session.pendingCancelRequestId = undefined;
      durableChanged = true;
    }
    if (durableChanged) {
      await this.ctx.persist();
    }
    return {
      ok: true,
      status: session.status,
      closeRequest: session.pendingCloseRequest ?? null,
      ...(cancelRequestId !== null ? { cancelRequestId } : {}),
    };
  }

  async unregisterCliSession(
    sessionId: string,
    params: UnregisterCliSessionParams = {},
  ): Promise<SessionSummary> {
    const session = this.ctx.requireSession(sessionId);
    if (isSessionTerminal(session.status)) {
      if (session.origin !== "cli") {
        return this.ctx.toSummary(session);
      }
      let updated = false;
      const existing = session.cliUnregisterOutcome;
      const nextExitCode =
        params.exitCode !== undefined && params.exitCode !== null
          ? params.exitCode
          : (existing?.exitCode ?? session.exitCode);
      const nextSignal =
        params.signal !== undefined && params.signal !== null
          ? params.signal
          : (existing?.signal ?? session.reason?.signal ?? null);
      const nextCancelled =
        params.cancelled !== undefined
          ? params.cancelled === true
          : (existing?.cancelled ?? false);
      const nextCrashed =
        params.crashed !== undefined
          ? params.crashed === true
          : (existing?.crashed ?? session.status === "crashed");
      const nextOutputCid =
        params.outputCid !== undefined && params.outputCid !== null
          ? params.outputCid
          : (existing?.outputCid ?? session.outputCid ?? null);
      const nextError =
        params.error !== undefined && params.error !== null
          ? params.error
          : (existing?.error ?? session.error ?? null);

      if (
        params.exitCode !== undefined &&
        params.exitCode !== null &&
        session.exitCode !== params.exitCode
      ) {
        session.exitCode = params.exitCode;
        updated = true;
      }
      if (
        params.outputCid !== undefined &&
        params.outputCid !== null &&
        !session.outputCid
      ) {
        session.outputCid = params.outputCid;
        if (params.saved !== undefined) {
          session.saved = params.saved;
        }
        updated = true;
      }
      if (
        !existing ||
        existing.exitCode !== nextExitCode ||
        existing.signal !== nextSignal ||
        existing.cancelled !== nextCancelled ||
        existing.crashed !== nextCrashed ||
        existing.outputCid !== nextOutputCid ||
        existing.error !== nextError
      ) {
        session.cliUnregisterOutcome = {
          exitCode: nextExitCode,
          signal: nextSignal,
          cancelled: nextCancelled,
          crashed: nextCrashed,
          outputCid: nextOutputCid,
          error: nextError,
        };
        updated = true;
      }
      if (
        session.reason &&
        ((params.exitCode !== undefined &&
          params.exitCode !== null &&
          (session.reason.exitCode === undefined ||
            session.reason.exitCode === null)) ||
          (params.signal !== undefined &&
            params.signal !== null &&
            (session.reason.signal === undefined ||
              session.reason.signal === null)))
      ) {
        session.reason = {
          ...session.reason,
          ...(params.exitCode !== undefined && params.exitCode !== null
            ? { exitCode: params.exitCode }
            : {}),
          ...(params.signal !== undefined && params.signal !== null
            ? { signal: params.signal }
            : {}),
        };
        updated = true;
      }
      if (updated) {
        session.updatedAt = new Date().toISOString();
        await this.ctx.persist();
        this.ctx.emitSessionState(session);
      }
      return this.ctx.toSummary(session);
    }
    session.unsubChannelClose?.();
    session.unsubChannelClose = undefined;
    const channelEndpoint = session.channelEndpoint;
    session.channelEndpoint = undefined;
    const client = session.downstreamClient;
    session.downstreamClient = undefined;
    await client?.close().catch(() => {});
    await channelEndpoint?.close("CLI session ended.").catch(() => {});

    const pendingReason = session.pendingCloseRequest?.reason;
    session.pendingCloseRequest = undefined;
    session.updatedAt = new Date().toISOString();

    const exitCode =
      params.exitCode !== undefined ? params.exitCode : undefined;
    const signal = params.signal !== undefined ? params.signal : null;
    const cancelled = params.cancelled === true;
    const crashed = params.crashed === true;
    const isGraceful =
      !crashed &&
      !cancelled &&
      signal === null &&
      (exitCode === undefined || exitCode === null || exitCode === 0);

    session.cliUnregisterOutcome = {
      exitCode: exitCode !== undefined ? exitCode : isGraceful ? 0 : 1,
      signal,
      cancelled,
      crashed,
      outputCid: params.outputCid ?? null,
      error: params.error ?? null,
    };

    if (isGraceful) {
      session.exitCode = 0;
      const reasonCode: SessionStatusReason["code"] =
        pendingReason === "idle_timeout"
          ? "idle_timeout"
          : pendingReason === "daemon_shutdown"
            ? "daemon_shutdown"
            : pendingReason === "embed_parent_cleanup"
              ? "embed_parent_cleanup"
              : "completed";
      this.ctx.setStatus(session, "finished", reasonCode, "cli_ack", null, {
        code: 0,
        signal: null,
      });
      session.saved = params.saved ?? false;
      session.outputCid = params.outputCid ?? null;
    } else if (cancelled) {
      session.exitCode = exitCode ?? 130;
      this.ctx.setStatus(
        session,
        "interrupted",
        "user_cancelled",
        "cli_ack",
        params.error ?? "CLI session cancelled.",
        { code: exitCode ?? null, signal },
      );
      session.saved = false;
      session.outputCid = null;
    } else if (isExternalInterruption(exitCode ?? null, signal)) {
      session.exitCode = exitCode ?? 130;
      this.ctx.setStatus(
        session,
        "interrupted",
        "external_interrupt",
        "cli_ack",
        params.error ??
          `CLI session was interrupted (code=${String(exitCode ?? null)}, signal=${String(signal)}).`,
        { code: exitCode ?? null, signal },
      );
      session.saved = false;
      session.outputCid = null;
    } else {
      session.exitCode = exitCode ?? 1;
      this.ctx.setStatus(
        session,
        "crashed",
        exitCode === 0 || exitCode === undefined || exitCode === null
          ? "app_error"
          : "app_exit_nonzero",
        "cli_ack",
        params.error ?? "CLI session exited abnormally.",
        { code: exitCode ?? null, signal },
      );
      session.saved = false;
      session.outputCid = null;
    }

    const waiters = session.cliCloseWaiters.splice(0);
    for (const wake of waiters) wake();

    await this.ctx.drainPendingEmbedCleanups();
    await this.ctx.persist();
    this.ctx.emitSessionState(session);
    return this.ctx.toSummary(session);
  }

  async resolveOpenTargetForEmbed(
    spec: EmbedSessionTargetSpec,
    signal?: AbortSignal,
  ): Promise<ResolvedOpenTarget | null> {
    signal?.throwIfAborted();
    if (!this.ctx.runHost) {
      throw new SessionRegistryError(
        "DAEMON_UNAVAILABLE",
        "SessionRegistry is not configured with a runHost.",
      );
    }
    const resolvedTarget = await this.ctx.resolveTarget(spec.target);
    signal?.throwIfAborted();
    const resolvedApp = spec.appCid !== null ? spec.appCid : undefined;
    signal?.throwIfAborted();

    if (!this.ctx.runHost.resolveOpenTarget) {
      return null;
    }

    try {
      const preResolved = await this.ctx.runHost.resolveOpenTarget({
        target: resolvedTarget,
        ...(spec.swarm !== null ? { swarm: spec.swarm } : {}),
        ...(resolvedApp !== undefined ? { appCid: resolvedApp } : {}),
        ...(signal !== undefined ? { signal } : {}),
      });
      signal?.throwIfAborted();
      if (!preResolved.appCid && spec.appCid === null) {
        throw new EmbedSessionError(
          "EMBED_NO_APP_BOUND",
          `Target "${spec.target}" has no bound default Open App.`,
          {
            target: spec.target,
            ...(preResolved.inputSchema !== undefined
              ? { schemaCid: preResolved.inputSchema }
              : {}),
          },
        );
      }
      return preResolved;
    } catch (cause) {
      if (cause instanceof EmbedSessionError) {
        throw cause;
      }
      if (
        cause instanceof HostError &&
        (cause.code === "NO_ASSOCIATION" || cause.code === "EMBED_NO_APP_BOUND")
      ) {
        const schemaMatch = /Schema\s+(\S+)/.exec(cause.message);
        const schemaCid =
          typeof cause.details?.schemaCid === "string"
            ? cause.details.schemaCid
            : schemaMatch?.[1];
        throw new EmbedSessionError("EMBED_NO_APP_BOUND", cause.message, {
          target: spec.target,
          ...(schemaCid !== undefined ? { schemaCid } : {}),
        });
      }
      throw cause;
    }
  }

  matchesEmbedScope(
    child: string,
    parent: string,
    target: ResolvedOpenTarget,
    newSession: boolean,
  ): boolean {
    const s = this.ctx.sessions.get(child);
    return Boolean(
      s &&
      s.origin === "daemon" &&
      s.owned &&
      (s.status === "active" || s.status === "detached") &&
      s.mode === "open" &&
      s.ephemeralLifecycle.kind !== "managed" &&
      s.ephemeralLifecycle.ownerSessionId === parent &&
      s.appCid === target.appCid &&
      s.bundleCid === target.bundleCid &&
      s.confirmedCid === target.bundleCid &&
      (!s.targetBaseCid ||
        s.targetBaseCid ===
          (target.openTarget?.initialCid ?? target.bundleCid)) &&
      s.reuseKey === (newSession ? null : target.reuseKey) &&
      !s.attachedBrowserClients.size &&
      !s.attachedViewports.size,
    );
  }

  findReusableSessionForEmbed(
    reuseKey: string,
    eligible?: (id: string) => boolean,
  ): string | null {
    const existing = this.findReusableSession(reuseKey, eligible);
    return existing ? existing.sessionId : null;
  }

  getInFlightOpenForEmbed(
    reuseKey: string,
    signal?: AbortSignal,
  ): {
    readonly promise: Promise<string>;
    readonly ownerSessionId: string | null;
  } | null {
    const inFlight = this.inFlightOpenByKey.get(reuseKey);
    if (!inFlight) return null;
    inFlight.attachWaiter?.(signal);
    return {
      promise: inFlight.promise.then((res) => res.session.sessionId),
      ownerSessionId: inFlight.ownerSessionId,
    };
  }

  async spawnOpenTargetForEmbed(
    spec: EmbedSessionTargetSpec,
    preResolved: ResolvedOpenTarget | null,
    parentSessionId: string,
    signalOrLegacyDepth?: AbortSignal | number,
  ): Promise<string> {
    const signal =
      typeof signalOrLegacyDepth === "number" ? undefined : signalOrLegacyDepth;
    signal?.throwIfAborted();
    if (!this.ctx.runHost) {
      throw new SessionRegistryError(
        "DAEMON_UNAVAILABLE",
        "SessionRegistry is not configured with a runHost.",
      );
    }
    const reuseKey = spec.newSession ? null : (preResolved?.reuseKey ?? null);
    const sharedController = new AbortController();
    const waiterCleanups: Array<() => void> = [];
    let activeWaiters = 0;
    let settled = false;
    const attachWaiter = (waiterSignal?: AbortSignal): void => {
      if (settled) return;
      if (waiterSignal?.aborted) return;
      activeWaiters++;
      if (waiterSignal) {
        const onAbort = () => {
          activeWaiters--;
          if (activeWaiters <= 0 && !settled) {
            sharedController.abort(waiterSignal.reason);
          }
        };
        waiterSignal.addEventListener("abort", onAbort, { once: true });
        waiterCleanups.push(() => {
          waiterSignal.removeEventListener("abort", onAbort);
        });
      }
    };
    attachWaiter(signal);

    const launchTask = (async (): Promise<{
      readonly session: SessionSummary;
      readonly tools: AppToolInlineSummary[];
      readonly views: readonly AppViewSpec[];
      readonly reused: boolean;
    }> => {
      sharedController.signal.throwIfAborted();
      let slot: CapacitySlotLease | undefined;
      let prepared: PreparedRun | undefined;
      let handedOff = false;
      try {
        const resolvedTarget =
          preResolved?.normalizedTarget ??
          (await this.ctx.resolveTarget(spec.target));
        sharedController.signal.throwIfAborted();
        const resolvedApp =
          preResolved?.appCid ??
          (spec.appCid !== null ? spec.appCid : undefined);
        sharedController.signal.throwIfAborted();
        slot = await this.ctx.acquireCapacitySlot({
          resolvedAppCid: resolvedApp,
          signal: sharedController.signal,
        });
        sharedController.signal.throwIfAborted();
        prepared = await this.ctx.runHost!.prepareRun({
          origin: "open",
          target: resolvedTarget,
          ...(spec.swarm !== null ? { swarm: spec.swarm } : {}),
          ...(resolvedApp !== undefined ? { appCid: resolvedApp } : {}),
          ...(preResolved !== null ? { preResolved } : {}),
          history: true,
          retain: true,
          signal: sharedController.signal,
        });
        sharedController.signal.throwIfAborted();
        handedOff = true;
        const launched = await this.launchDaemonSession(
          "open",
          prepared,
          {
            target: preResolved?.targetLabel ?? spec.target,
            swarm: preResolved?.swarmUrl ?? spec.swarm,
            reuseKey,
            targetBaseCid:
              preResolved?.openTarget?.initialCid ??
              prepared.openTarget?.initialCid ??
              null,
            ephemeralLifecycle: {
              kind: "ephemeral-active",
              ownerSessionId: parentSessionId,
            },
            signal: sharedController.signal,
          },
          slot,
        );
        return { ...launched, reused: false };
      } catch (cause) {
        if (prepared && !handedOff) {
          await this.ctx
            .runHost!.cancelRun(prepared.runId, {
              exitCode: 1,
              reason: formatError(cause),
            })
            .catch(() => {});
        }
        throw cause;
      } finally {
        settled = true;
        for (const cleanup of waiterCleanups) {
          cleanup();
        }
        waiterCleanups.length = 0;
        slot?.release();
      }
    })();

    if (!spec.newSession && reuseKey !== null) {
      const entry = {
        promise: launchTask,
        ownerSessionId: parentSessionId,
        attachWaiter,
      };
      this.inFlightOpenByKey.set(reuseKey, entry);
      void launchTask
        .finally(() => {
          if (this.inFlightOpenByKey.get(reuseKey) === entry) {
            this.inFlightOpenByKey.delete(reuseKey);
          }
        })
        .catch(() => {});
    }

    const result = await launchTask;
    return result.session.sessionId;
  }
}
