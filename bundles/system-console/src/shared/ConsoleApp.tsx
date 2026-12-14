import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, X } from "lucide-react";
import type {
  EmbedLimitsConfig,
  EmbedSessionSnapshot,
  EmbedTheme,
} from "@ipab/mcp-apps-sdk/view";
import {
  isGlobalConsoleTab,
  safeLoopbackHref,
  shortCid,
  toEmbedClient,
  type CloseOperationResponse,
  type ClosePreviewResponse,
  type ConnectionsResponse,
  type ConsoleClientPort,
  type ConsoleFsEntry,
  type ConsoleTab,
  type DiagnosticsResponse,
  type InitialConsoleBootstrap,
  type LogPageResponse,
  type OverviewResponse,
  type RunsResponse,
  type SessionDetailResponse,
  type StorageResponse,
} from "./model.js";
import { SwarmSelectionProvider, useSelectedSwarm } from "./swarm-context.js";
import { TopBar } from "./TopBar.js";
import { FileExplorerView, useFileExplorerState } from "./FileExplorerView.js";
import { SpotlightSearchModal } from "./SpotlightSearchModal.js";
import { GlobalSystemView } from "./GlobalSystemView.js";
import {
  EmbeddedSessionFrame,
  type EmbeddedSessionOpenMetadata,
} from "./EmbeddedSessionFrame.js";

function deriveOpenMetadataFromDetail(
  session: SessionDetailResponse["session"],
): EmbeddedSessionOpenMetadata | null {
  const supportsOpenSave =
    session.supportsOpenSave !== undefined
      ? session.supportsOpenSave
      : session.mode === "open";
  if (!supportsOpenSave) {
    return null;
  }
  const latestCheckpointCid =
    session.checkpoints.length > 0
      ? session.checkpoints[session.checkpoints.length - 1]!.bundleCid
      : null;
  return {
    supportsOpenSave: true,
    dirty: session.dirty ?? session.sdkMetadata?.dirty ?? false,
    confirmedCid:
      session.confirmedCid ?? latestCheckpointCid ?? session.bundleCid ?? null,
  };
}

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export const POLL_INTERVAL_MS = 3_000;

interface ConsoleAppProps {
  readonly initial: InitialConsoleBootstrap;
  readonly client?: ConsoleClientPort;
  readonly pollIntervalMs?: number;
  readonly theme?: EmbedTheme;
  readonly embedLimits?: Partial<EmbedLimitsConfig>;
  readonly onOpenEmbeddedBundle?: (entry: ConsoleFsEntry) => void;
}

function badgeTone(status: string | null | undefined): string {
  const s = (status ?? "unknown").toLowerCase();
  if (s === "ok" || s === "active" || s === "succeeded" || s === "completed") {
    return "badge badge-ok";
  }
  if (
    s === "error" ||
    s === "denied" ||
    s === "failed" ||
    s === "crashed" ||
    s === "conflict"
  ) {
    return "badge badge-danger";
  }
  if (
    s === "detached" ||
    s === "disconnected" ||
    s === "interrupted" ||
    s === "closing" ||
    s === "finalizing" ||
    s === "uncertain" ||
    s === "partial" ||
    s === "prepared" ||
    s === "stale"
  ) {
    return "badge badge-warn";
  }
  return "badge badge-muted";
}

export function ConsoleApp(props: ConsoleAppProps) {
  return (
    <SwarmSelectionProvider
      {...(props.client ? { client: props.client } : {})}
      {...(props.initial.swarms !== undefined
        ? { initialSwarms: props.initial.swarms }
        : {})}
      {...(props.pollIntervalMs !== undefined
        ? { pollIntervalMs: props.pollIntervalMs }
        : {})}
    >
      <ConsoleAppInner {...props} />
    </SwarmSelectionProvider>
  );
}

function ConsoleAppInner({
  initial,
  client,
  pollIntervalMs = POLL_INTERVAL_MS,
  theme = "system",
  embedLimits,
  onOpenEmbeddedBundle,
}: ConsoleAppProps) {
  const swarmCtx = useSelectedSwarm();
  const embedClient = useMemo(() => toEmbedClient(client), [client]);
  const swarmMenuTriggerRef = useRef<HTMLButtonElement | null>(null);
  const [tab, setTab] = useState<ConsoleTab>(initial.config.defaultTab);
  const [spotlightOpen, setSpotlightOpen] = useState(false);
  const [profileDisplayName, setProfileDisplayName] = useState<string | null>(
    initial.profile?.displayName ?? null,
  );
  const [runsScope, setRunsScope] = useState<
    "active" | "attention" | "history"
  >("active");
  const [overview, setOverview] = useState<OverviewResponse | null>(
    initial.overview,
  );
  const [runs, setRuns] = useState<RunsResponse | null>(null);
  const [connections, setConnections] = useState<ConnectionsResponse | null>(
    null,
  );
  const [storage, setStorage] = useState<StorageResponse | null>(null);
  const [diagnostics, setDiagnostics] = useState<DiagnosticsResponse | null>(
    null,
  );
  const [selectedSession, setSelectedSession] =
    useState<SessionDetailResponse | null>(null);
  const [drawerEmbedExpanded, setDrawerEmbedExpanded] = useState(true);
  const [liveSessionSnapshot, setLiveSessionSnapshot] =
    useState<EmbedSessionSnapshot | null>(null);
  const [selectedLog, setSelectedLog] = useState<LogPageResponse | null>(null);
  const [logStream, setLogStream] = useState<"stdout" | "stderr">("stdout");
  const [closePreview, setClosePreview] = useState<{
    readonly action: "save" | "discard" | "close" | "cleanup";
    readonly data: ClosePreviewResponse;
  } | null>(null);
  const [lastCloseOp, setLastCloseOp] = useState<CloseOperationResponse | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initial.error);
  const [staleNotice, setStaleNotice] = useState(false);
  const mounted = useRef(true);
  const activeAbort = useRef<AbortController | null>(null);
  const inspectSeqRef = useRef(0);

  const explorer = useFileExplorerState(
    client,
    swarmCtx.selectedIdentityKey,
    swarmCtx.selectedSwarm,
    swarmCtx.selectionState,
  );

  // Load local profile display name (graceful degradation to null -> "Profile")
  useEffect(() => {
    if (!client) return;
    if (initial.profile !== undefined) {
      setProfileDisplayName(initial.profile?.displayName ?? null);
      return;
    }
    const controller = new AbortController();
    void client
      .profile(controller.signal)
      .then((res) => {
        if (!mounted.current || controller.signal.aborted) return;
        setProfileDisplayName(res.displayName ?? null);
      })
      .catch(() => {
        if (!mounted.current || controller.signal.aborted) return;
        setProfileDisplayName(null);
      });
    return () => {
      controller.abort();
    };
  }, [client, initial.profile]);

  // Global Cmd+K / Ctrl+K shortcut for Spotlight
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "k") {
        if (swarmCtx.selectedSwarm && swarmCtx.selectionState !== "loading") {
          event.preventDefault();
          setSpotlightOpen((prev) => !prev);
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [swarmCtx.selectedSwarm, swarmCtx.selectionState]);

  const loadTab = useCallback(
    async (
      targetTab: ConsoleTab,
      targetScope: "active" | "attention" | "history",
      signal?: AbortSignal,
    ) => {
      if (!client || targetTab === "files") return;
      try {
        if (targetTab === "overview") {
          const data = await client.overview(signal);
          if (!mounted.current || signal?.aborted) return;
          setOverview(data);
        } else if (targetTab === "runs") {
          const data = await client.runs({ scope: targetScope }, signal);
          if (!mounted.current || signal?.aborted) return;
          setRuns(data);
        } else if (targetTab === "connections") {
          const data = await client.connections({}, signal);
          if (!mounted.current || signal?.aborted) return;
          setConnections(data);
        } else if (targetTab === "storage") {
          const data = await client.storage({}, signal);
          if (!mounted.current || signal?.aborted) return;
          setStorage(data);
        } else {
          const data = await client.diagnostics({}, signal);
          if (!mounted.current || signal?.aborted) return;
          setDiagnostics(data);
        }
        setError(null);
        setStaleNotice(false);
      } catch (cause) {
        if (!mounted.current || signal?.aborted) return;
        setError(errorText(cause));
        setStaleNotice(true);
      }
    },
    [client],
  );

  useEffect(() => {
    if (initial.overview) setOverview(initial.overview);
  }, [initial.overview]);

  useEffect(() => {
    if (initial.error) setError(initial.error);
  }, [initial.error]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      activeAbort.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!client || tab === "files") return;
    const controller = new AbortController();
    activeAbort.current?.abort();
    activeAbort.current = controller;
    void loadTab(tab, runsScope, controller.signal);

    const intervalMs = Math.max(POLL_INTERVAL_MS, pollIntervalMs);
    const timer = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void loadTab(tab, runsScope, controller.signal);
    }, intervalMs);

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void loadTab(tab, runsScope, controller.signal);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      controller.abort();
    };
  }, [client, tab, runsScope, pollIntervalMs, loadTab]);

  useEffect(() => {
    if (!closePreview) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        setClosePreview(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [closePreview]);

  const focusSwarmSwitcher = () => {
    swarmMenuTriggerRef.current?.focus();
  };

  const handleManualRefresh = async () => {
    if (!client || busy) return;
    setBusy(true);
    try {
      if (tab === "connections") {
        const refreshed = await client.refresh({});
        setConnections({
          snapshotVersion: (connections?.snapshotVersion ?? 0) + 1,
          sampledAt: refreshed.sampledAt,
          observedAt: refreshed.sampledAt,
          items: refreshed.connections,
          nextCursor: null,
        });
        await swarmCtx.reloadCatalog();
        setError(null);
        setStaleNotice(false);
      } else {
        await Promise.all([loadTab(tab, runsScope), swarmCtx.reloadCatalog()]);
      }
    } catch (cause) {
      setError(errorText(cause));
      setStaleNotice(true);
    } finally {
      setBusy(false);
    }
  };

  const inspectSession = async (sessionId: string) => {
    if (!client) return;
    const seq = ++inspectSeqRef.current;
    setBusy(true);
    try {
      const detail = await client.session(sessionId);
      if (!mounted.current || seq !== inspectSeqRef.current) return;
      setSelectedSession(detail);
      setLiveSessionSnapshot(null);
      setDrawerEmbedExpanded(true);
      setSelectedLog(null);
      setError(null);
    } catch (cause) {
      if (!mounted.current || seq !== inspectSeqRef.current) return;
      setError(errorText(cause));
    } finally {
      if (mounted.current && seq === inspectSeqRef.current) {
        setBusy(false);
      }
    }
  };

  const loadLog = async (
    runId: string,
    stream: "stdout" | "stderr",
    offsetBytes = 0,
  ) => {
    if (!client) return;
    setBusy(true);
    try {
      const page = await client.log({ runId, stream, offsetBytes });
      setLogStream(stream);
      setSelectedLog(page);
      setError(null);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const requestClosePreview = async (
    sessionId: string,
    action: "save" | "discard" | "close" | "cleanup",
  ) => {
    if (!client) return;
    setBusy(true);
    try {
      const preview = await client.closePreview({ sessionId, action });
      setClosePreview({ action, data: preview });
      setError(null);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
    }
  };

  const confirmCloseCommit = async () => {
    if (!client || !closePreview) return;
    setBusy(true);
    try {
      const op = await client.closeCommit({
        ticket: closePreview.data.ticket,
        expectedControlVersion: closePreview.data.controlVersion,
        confirmed: true,
      });
      setLastCloseOp(op);
      setClosePreview(null);
      setError(null);
      await loadTab("runs", runsScope);
    } catch (cause) {
      setError(errorText(cause));
      setClosePreview(null);
    } finally {
      setBusy(false);
    }
  };

  const sampledLabel =
    [overview, runs, connections, storage, diagnostics].find(Boolean)
      ?.sampledAt ?? "—";

  return (
    <div className="console-app-shell">
      <TopBar
        title={initial.config.title}
        activeTab={tab}
        onSelectFiles={() => {
          setTab("files");
        }}
        onSelectGlobalView={(next) => {
          setTab(next);
        }}
        onOpenSpotlight={() => {
          setSpotlightOpen(true);
        }}
        swarmCtx={swarmCtx}
        profileDisplayName={profileDisplayName}
        swarmMenuTriggerRef={swarmMenuTriggerRef}
        hasClient={Boolean(client)}
      />

      <main className="console-main">
        {swarmCtx.selectionState === "catalog-error" && (
          <div className="alert-banner alert-banner-row" role="alert">
            <span>
              <strong>Swarm 目录加载失败：</strong>
              {swarmCtx.catalogError ?? "无法读取本机 Swarm 登记目录。"}
            </span>
            <button
              type="button"
              className="icon-btn icon-btn-primary"
              aria-label="重试加载目录"
              title="重试加载目录"
              disabled={!client || swarmCtx.busy}
              onClick={() => void swarmCtx.reloadCatalog()}
            >
              <RefreshCw size={14} aria-hidden="true" />
            </button>
          </div>
        )}

        {(swarmCtx.selectionState === "invalid-default" ||
          swarmCtx.selectionState === "removed" ||
          swarmCtx.selectionState === "identity-changed") && (
          <div className="alert-banner alert-banner-row" role="alert">
            <span>
              <strong>
                {swarmCtx.selectionState === "invalid-default"
                  ? "CLI 默认 Swarm 无效："
                  : swarmCtx.selectionState === "identity-changed"
                    ? "Swarm 登记身份已变更："
                    : "已选 Swarm 已移除："}
              </strong>
              {swarmCtx.selectionNotice}
            </span>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={focusSwarmSwitcher}
            >
              另选空间
            </button>
          </div>
        )}

        {swarmCtx.selectionState === "unset-default" &&
          swarmCtx.selectionNotice &&
          !swarmCtx.noticeDismissed && (
            <div className="notice-banner" role="status">
              <span>
                <strong>未设置 CLI 默认 Swarm：</strong>
                {swarmCtx.selectionNotice}
              </span>
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭提示"
                title="关闭提示"
                onClick={swarmCtx.dismissNotice}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          )}

        {swarmCtx.selectionState === "ready" &&
          swarmCtx.selectionNotice &&
          !swarmCtx.noticeDismissed && (
            <div className="notice-banner" role="status">
              <span>{swarmCtx.selectionNotice}</span>
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭提示"
                title="关闭提示"
                onClick={swarmCtx.dismissNotice}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
          )}

        {swarmCtx.actionError && (
          <div className="alert-banner" role="alert">
            <strong>Swarm 状态刷新失败：</strong>
            {swarmCtx.actionError}
          </div>
        )}

        {error && (
          <div className="alert-banner" role="alert">
            <strong>Observation notice:</strong> {error}
          </div>
        )}

        {lastCloseOp && (
          <section
            className="operation-banner"
            aria-label="Latest close operation"
          >
            <div className="op-head">
              <span className={badgeTone(lastCloseOp.status)}>
                Close {lastCloseOp.action}: {lastCloseOp.status}
              </span>
              <span className="mono">
                op={shortCid(lastCloseOp.operationId)} · session=
                {lastCloseOp.sessionId}
              </span>
              <button
                type="button"
                className="icon-btn"
                aria-label="Dismiss"
                title="Dismiss"
                onClick={() => {
                  setLastCloseOp(null);
                }}
              >
                <X size={14} aria-hidden="true" />
              </button>
            </div>
            <p className="op-detail">
              saveRequested={String(lastCloseOp.saveRequested)} ·
              savedConfirmed=
              {String(lastCloseOp.savedConfirmed)} · processExited=
              {String(lastCloseOp.processExited)} · history=
              {lastCloseOp.historyState}
              {lastCloseOp.outputCid
                ? ` · output=${shortCid(lastCloseOp.outputCid)}`
                : ""}
              {lastCloseOp.error ? ` · error=${lastCloseOp.error}` : ""}
            </p>
          </section>
        )}

        {tab === "files" && (
          <FileExplorerView
            swarmCtx={swarmCtx}
            explorer={explorer}
            onFocusSwarmSwitcher={focusSwarmSwitcher}
            hasClient={Boolean(client)}
            embedClient={embedClient}
            theme={theme}
            {...(embedLimits ? { embedLimits } : {})}
            {...(onOpenEmbeddedBundle ? { onOpenEmbeddedBundle } : {})}
          />
        )}

        {isGlobalConsoleTab(tab) && (
          <GlobalSystemView
            tab={tab}
            onSelectTab={(next) => {
              setTab(next);
            }}
            onBackToFiles={() => {
              setTab("files");
            }}
            swarmCtx={swarmCtx}
            onFocusSwarmSwitcher={focusSwarmSwitcher}
            overview={overview}
            connections={connections}
            storage={storage}
            diagnostics={diagnostics}
            sampledLabel={sampledLabel}
            staleNotice={staleNotice}
            busy={busy}
            hasClient={Boolean(client)}
            onManualRefresh={() => void handleManualRefresh()}
            runsContent={
              <section className="panel" aria-label="Runs and Sessions">
                <header className="panel-head">
                  <div className="badge-row">
                    <h2>Runs &amp; Sessions</h2>
                    <span className="badge global-scope-badge">
                      本机全局范围
                    </span>
                  </div>
                  <div className="row-actions">
                    <div
                      className="segmented"
                      role="group"
                      aria-label="Run scope"
                    >
                      <button
                        type="button"
                        className={
                          runsScope === "active"
                            ? "btn btn-primary btn-sm"
                            : "btn btn-ghost btn-sm"
                        }
                        onClick={() => {
                          setRunsScope("active");
                        }}
                      >
                        Active
                      </button>
                      <button
                        type="button"
                        className={
                          runsScope === "attention"
                            ? "btn btn-primary btn-sm"
                            : "btn btn-ghost btn-sm"
                        }
                        onClick={() => {
                          setRunsScope("attention");
                        }}
                      >
                        Needs attention
                      </button>
                      <button
                        type="button"
                        className={
                          runsScope === "history"
                            ? "btn btn-primary btn-sm"
                            : "btn btn-ghost btn-sm"
                        }
                        onClick={() => {
                          setRunsScope("history");
                        }}
                      >
                        History
                      </button>
                    </div>
                  </div>
                </header>
                <p className="scope-note">
                  反映本机 Daemon 全局运行与 Session 记录，不受当前所选 Swarm
                  过滤。
                </p>
                {!runs ? (
                  <p className="muted">Loading runs…</p>
                ) : runs.items.length === 0 ? (
                  <p className="muted">No {runs.scope} entries recorded.</p>
                ) : (
                  <div className="table-wrap">
                    <table className="data-table">
                      <thead>
                        <tr>
                          <th>Run / Session</th>
                          <th>Phase / Status</th>
                          <th>App / Output CID</th>
                          <th>Revision / Dirty</th>
                          <th>Actions</th>
                        </tr>
                      </thead>
                      <tbody>
                        {runs.items.map((item) => {
                          const safeUrl = safeLoopbackHref(item.webUrl);
                          return (
                            <tr key={item.key}>
                              <td className="mono">
                                <div>{item.runId ?? "no-runId"}</div>
                                <div className="muted">
                                  {item.sessionId ?? "no-session"} (
                                  {item.origin})
                                </div>
                              </td>
                              <td>
                                <span className={badgeTone(item.phase)}>
                                  {item.phase === "session-only"
                                    ? "No Run history"
                                    : item.phase}
                                </span>
                                {item.sessionStatus && (
                                  <span
                                    className={badgeTone(item.sessionStatus)}
                                  >
                                    {item.sessionStatus}
                                  </span>
                                )}
                                {item.sessionReason && (
                                  <div
                                    className="muted"
                                    title={`Observed by ${item.sessionReason.source} at ${item.sessionReason.observedAt}`}
                                  >
                                    {item.sessionReason.code}
                                  </div>
                                )}
                                {item.sessionStatus === "disconnected" && (
                                  <div className="muted">
                                    Connection lost; App may still be running.
                                  </div>
                                )}
                              </td>
                              <td className="mono">
                                <div>app: {shortCid(item.appCid)}</div>
                                <div>
                                  out:{" "}
                                  {item.outputCid
                                    ? shortCid(item.outputCid)
                                    : item.candidateOutputCid
                                      ? `candidate ${shortCid(item.candidateOutputCid)}`
                                      : "—"}
                                </div>
                              </td>
                              <td className="mono">
                                <div>
                                  rev={String(item.revision ?? "unknown")} · cp=
                                  {item.checkpointsCount}
                                </div>
                                <div className="muted">
                                  dirty={String(item.dirty ?? "unknown")} ·
                                  submitted=
                                  {String(item.submitted ?? "unknown")}
                                </div>
                              </td>
                              <td>
                                <div className="row-actions">
                                  {item.sessionId && (
                                    <button
                                      type="button"
                                      className="btn btn-ghost"
                                      onClick={() =>
                                        void inspectSession(item.sessionId!)
                                      }
                                    >
                                      Inspect
                                    </button>
                                  )}
                                  {item.runId && (
                                    <button
                                      type="button"
                                      className="btn btn-ghost"
                                      onClick={() =>
                                        void loadLog(item.runId!, "stdout", 0)
                                      }
                                    >
                                      Logs
                                    </button>
                                  )}
                                  {safeUrl && (
                                    <a
                                      className="btn btn-ghost"
                                      href={safeUrl}
                                      target="_blank"
                                      rel="noreferrer"
                                    >
                                      Web UI
                                    </a>
                                  )}
                                </div>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}

                {selectedSession &&
                  (() => {
                    const session = selectedSession.session;
                    const baseOpenMeta = deriveOpenMetadataFromDetail(session);
                    const effectiveSessionStatus =
                      liveSessionSnapshot?.sessionId === session.sessionId
                        ? liveSessionSnapshot.status
                        : session.status;
                    const effectiveDrawerOpenMeta: EmbeddedSessionOpenMetadata | null =
                      liveSessionSnapshot?.sessionId === session.sessionId
                        ? liveSessionSnapshot.mode === "open"
                          ? {
                              supportsOpenSave: true,
                              dirty: liveSessionSnapshot.dirty,
                              confirmedCid: liveSessionSnapshot.confirmedCid,
                            }
                          : null
                        : baseOpenMeta;
                    const canEmbedSession =
                      Boolean(embedClient) &&
                      !session.isSelf &&
                      (session.status === "active" ||
                        session.status === "detached");

                    return (
                      <div className="drawer" aria-label="Session Detail">
                        <header className="panel-head">
                          <div className="badge-row">
                            <h3>Session {session.sessionId}</h3>
                            <span className={badgeTone(effectiveSessionStatus)}>
                              {effectiveSessionStatus}
                            </span>
                            {effectiveDrawerOpenMeta?.supportsOpenSave &&
                              effectiveDrawerOpenMeta.dirty && (
                                <span
                                  className="badge badge-warn"
                                  data-testid="drawer-dirty-badge"
                                >
                                  Unsaved
                                </span>
                              )}
                            {effectiveDrawerOpenMeta?.supportsOpenSave &&
                              effectiveDrawerOpenMeta.confirmedCid && (
                                <span
                                  className="badge badge-muted mono"
                                  data-testid="drawer-confirmed-cid"
                                  title={effectiveDrawerOpenMeta.confirmedCid}
                                >
                                  {shortCid(
                                    effectiveDrawerOpenMeta.confirmedCid,
                                  )}
                                </span>
                              )}
                          </div>
                          <div className="row-actions">
                            {canEmbedSession && (
                              <button
                                type="button"
                                className="btn btn-ghost btn-sm"
                                onClick={() => {
                                  setDrawerEmbedExpanded((prev) => !prev);
                                }}
                              >
                                {drawerEmbedExpanded
                                  ? "收起实时视图"
                                  : "展开实时视图"}
                              </button>
                            )}
                            <button
                              type="button"
                              className="icon-btn"
                              aria-label="Close panel"
                              title="Close panel"
                              onClick={() => {
                                setSelectedSession(null);
                                setLiveSessionSnapshot(null);
                              }}
                            >
                              <X size={14} aria-hidden="true" />
                            </button>
                          </div>
                        </header>
                        <p className="mono">
                          status={effectiveSessionStatus} · mode={session.mode}{" "}
                          · origin={session.origin} · pid=
                          {String(session.pid ?? "unknown")} · alive=
                          {String(session.processAlive ?? "unknown")} · source=
                          {session.metadataSource}
                        </p>
                        {session.reason && (
                          <p className="mono">
                            reason={session.reason.code} · observed by{" "}
                            {session.reason.source} at{" "}
                            {session.reason.observedAt} · exit=
                            {String(session.reason.exitCode ?? "unknown")} ·
                            signal={session.reason.signal ?? "none"}
                          </p>
                        )}
                        <div className="row-actions">
                          {session.allowedCloseActions.map((opt) => (
                            <button
                              key={opt.action}
                              type="button"
                              className={
                                opt.action === "discard"
                                  ? "btn btn-danger"
                                  : "btn btn-primary"
                              }
                              disabled={busy}
                              onClick={() =>
                                void requestClosePreview(
                                  session.sessionId,
                                  opt.action,
                                )
                              }
                            >
                              {opt.label}
                            </button>
                          ))}
                          {session.allowedCloseActions.length === 0 && (
                            <span className="muted">
                              No controlled close actions available for this
                              state.
                            </span>
                          )}
                        </div>
                        {session.isSelf && (
                          <p
                            className="muted session-self-note"
                            data-testid="session-self-embed-note"
                          >
                            当前正在查看 System Console
                            自身会话，不支持自嵌套实时视图。
                          </p>
                        )}
                        {canEmbedSession &&
                          embedClient &&
                          drawerEmbedExpanded && (
                            <div className="session-embed-section">
                              <EmbeddedSessionFrame
                                request={{
                                  kind: "session",
                                  sessionId: session.sessionId,
                                }}
                                client={embedClient}
                                title={`Session ${session.sessionId}`}
                                controlParams={{
                                  theme,
                                  sizing: {
                                    mode: "auto-height",
                                    minHeight: 240,
                                    maxHeight: 680,
                                    initialHeight: 360,
                                  },
                                }}
                                {...(embedLimits
                                  ? { limits: embedLimits }
                                  : {})}
                                initialOpenMetadata={baseOpenMeta}
                                onSnapshot={(snapshot) => {
                                  setLiveSessionSnapshot(snapshot);
                                }}
                                {...(session.runId
                                  ? {
                                      onViewLogs: () => {
                                        void loadLog(
                                          session.runId!,
                                          "stdout",
                                          0,
                                        );
                                      },
                                    }
                                  : {})}
                                testId="session-detail-embed"
                              />
                            </div>
                          )}
                        {session.checkpoints.length > 0 && (
                          <div className="sub-block">
                            <h4>
                              Observed Checkpoints (not final submission or
                              durable pin)
                            </h4>
                            <ul className="plain-list mono">
                              {session.checkpoints.map((cp) => (
                                <li key={`${cp.bundleCid}:${cp.revision}`}>
                                  rev {cp.revision} · {shortCid(cp.bundleCid)} ·{" "}
                                  {cp.createdAt}
                                </li>
                              ))}
                            </ul>
                          </div>
                        )}
                      </div>
                    );
                  })()}

                {selectedLog && (
                  <div className="drawer" aria-label="Redacted Run Logs">
                    <header className="panel-head">
                      <h3>
                        Log ({selectedLog.runId} · {logStream}) —{" "}
                        {selectedLog.page.state}
                      </h3>
                      <div className="row-actions">
                        <button
                          type="button"
                          className="btn btn-ghost"
                          onClick={() =>
                            void loadLog(selectedLog.runId, "stdout", 0)
                          }
                        >
                          stdout
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost"
                          onClick={() =>
                            void loadLog(selectedLog.runId, "stderr", 0)
                          }
                        >
                          stderr
                        </button>
                        {selectedLog.page.nextOffsetBytes !== null && (
                          <button
                            type="button"
                            className="btn btn-primary"
                            onClick={() =>
                              void loadLog(
                                selectedLog.runId,
                                logStream,
                                selectedLog.page.nextOffsetBytes!,
                              )
                            }
                          >
                            Next page
                          </button>
                        )}
                        <button
                          type="button"
                          className="icon-btn"
                          aria-label="Close logs"
                          title="Close logs"
                          onClick={() => {
                            setSelectedLog(null);
                          }}
                        >
                          <X size={14} aria-hidden="true" />
                        </button>
                      </div>
                    </header>
                    <p className="footnote">
                      Known secrets and Bearer patterns are redacted, but raw
                      App output may still contain sensitive domain data.
                    </p>
                    <pre className="log-box">
                      {selectedLog.page.state === "ok"
                        ? selectedLog.page.text || "(empty)"
                        : `State: ${selectedLog.page.state}${selectedLog.page.error ? ` (${selectedLog.page.error})` : ""}`}
                    </pre>
                  </div>
                )}
              </section>
            }
          />
        )}
      </main>

      <SpotlightSearchModal
        open={spotlightOpen}
        onOpenChange={setSpotlightOpen}
        client={client}
        identityKey={swarmCtx.selectedIdentityKey}
        swarmName={swarmCtx.selectedSwarm?.displayName ?? ""}
        onLocate={(entry) => {
          setTab("files");
          explorer.locateEntry(entry);
        }}
      />

      {closePreview && (
        <div
          className="modal-backdrop"
          role="dialog"
          aria-modal="true"
          aria-labelledby="close-confirm-title"
        >
          <div className="modal-card">
            <h2 id="close-confirm-title">
              Confirm Session Action: {closePreview.action}
            </h2>
            <p className="mono">
              session={closePreview.data.target.sessionId} · run=
              {closePreview.data.target.runId ?? "—"} · app=
              {shortCid(closePreview.data.target.appCid)}
            </p>
            <p className="mono">
              revision={String(closePreview.data.target.revision ?? "unknown")}{" "}
              · dirty={String(closePreview.data.target.dirty ?? "unknown")} ·
              controlVersion={closePreview.data.controlVersion}
            </p>
            <ul className="plain-list">
              {closePreview.data.warnings.map((warning) => (
                <li key={warning}>{warning}</li>
              ))}
            </ul>
            <p className="muted mono">
              Ticket expires at: {closePreview.data.expiresAt}
            </p>
            <div className="row-actions">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setClosePreview(null);
                }}
              >
                Cancel
              </button>
              <button
                type="button"
                className={
                  closePreview.action === "discard"
                    ? "btn btn-danger"
                    : "btn btn-primary"
                }
                disabled={busy}
                onClick={() => void confirmCloseCommit()}
              >
                Confirm {closePreview.action}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
