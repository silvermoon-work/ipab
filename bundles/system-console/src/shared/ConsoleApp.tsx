import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, X } from "lucide-react";
import type { EmbedLimitsConfig, EmbedTheme } from "@ipab/mcp-apps-sdk/view";
import {
  isGlobalConsoleTab,
  shortCid,
  toEmbedClient,
  type CloseOperationResponse,
  type ClosePreviewResponse,
  type ConnectionsResponse,
  type ConsoleClientPort,
  type ConsoleCloseAction,
  type ConsoleFsEntry,
  type ConsoleTab,
  type DiagnosticsResponse,
  type InitialConsoleBootstrap,
  type LogPageResponse,
  type OverviewResponse,
  type RunEntry,
  type RunScope,
  type RunsResponse,
  type SessionDetailResponse,
  type StorageResponse,
} from "./model.js";
import { SwarmSelectionProvider, useSelectedSwarm } from "./swarm-context.js";
import { TopBar } from "./TopBar.js";
import { FileExplorerView, useFileExplorerState } from "./FileExplorerView.js";
import { SpotlightSearchModal } from "./SpotlightSearchModal.js";
import { GlobalSystemView } from "./GlobalSystemView.js";
import { SessionsView } from "./SessionsView.js";
import {
  CloseConfirmDialog,
  type CloseCommitErrorState,
} from "./CloseConfirmDialog.js";
import {
  computeLoadedSampleCounts,
  extractConsoleErrorCode,
  sessionPrimaryTitle,
} from "./sessions-model.js";

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export const POLL_INTERVAL_MS = 3_000;

export interface ConsoleAppProps {
  readonly initial: InitialConsoleBootstrap;
  readonly client?: ConsoleClientPort;
  readonly pollIntervalMs?: number;
  readonly theme?: EmbedTheme;
  readonly embedLimits?: Partial<EmbedLimitsConfig>;
  readonly onOpenEmbeddedBundle?: (entry: ConsoleFsEntry) => void;
}

function closeOpBadgeTone(status: CloseOperationResponse["status"]): string {
  if (status === "completed") return "badge badge-ok";
  if (status === "failed") return "badge badge-danger";
  if (status === "closing") return "badge badge-info";
  return "badge badge-warn";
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
  const [runsScope, setRunsScope] = useState<RunScope>("all");
  const [overview, setOverview] = useState<OverviewResponse | null>(
    initial.overview,
  );
  const [runs, setRuns] = useState<RunsResponse | null>(null);
  const [runsLoading, setRunsLoading] = useState(false);
  const [runsLoadingMore, setRunsLoadingMore] = useState(false);
  const [runsError, setRunsError] = useState<string | null>(null);
  const [selectedRunKey, setSelectedRunKey] = useState<string | null>(null);
  const [connections, setConnections] = useState<ConnectionsResponse | null>(
    null,
  );
  const [storage, setStorage] = useState<StorageResponse | null>(null);
  const [diagnostics, setDiagnostics] = useState<DiagnosticsResponse | null>(
    null,
  );
  const [selectedSession, setSelectedSession] =
    useState<SessionDetailResponse | null>(null);
  const [sessionDetailLoading, setSessionDetailLoading] = useState(false);
  const [sessionDetailError, setSessionDetailError] = useState<string | null>(
    null,
  );
  const [selectedLog, setSelectedLog] = useState<LogPageResponse | null>(null);
  const [logStream, setLogStream] = useState<"stdout" | "stderr">("stdout");
  const [closePreview, setClosePreview] = useState<{
    readonly action: ConsoleCloseAction;
    readonly data: ClosePreviewResponse;
    readonly targetTitle: string | null;
  } | null>(null);
  const [closeCommitError, setCloseCommitError] =
    useState<CloseCommitErrorState | null>(null);
  const [lastCloseOp, setLastCloseOp] = useState<CloseOperationResponse | null>(
    null,
  );
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(initial.error);
  const [staleNotice, setStaleNotice] = useState(false);
  const mounted = useRef(true);
  const activeAbort = useRef<AbortController | null>(null);
  const inspectSeqRef = useRef(0);
  const lastActionTriggerRef = useRef<HTMLElement | null>(null);
  const appShellRef = useRef<HTMLDivElement | null>(null);
  const pendingFocusRestoreRef = useRef<{
    readonly hadFocusBeforeUnmount: boolean;
  } | null>(null);
  const windowBlurredRef = useRef(false);
  const [focusRestoreToken, setFocusRestoreToken] = useState(0);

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
    async (targetTab: ConsoleTab, signal?: AbortSignal) => {
      if (!client || targetTab === "files") return;
      if (targetTab === "runs") {
        setRunsLoading(true);
      }
      try {
        if (targetTab === "overview") {
          const data = await client.overview(signal);
          if (!mounted.current || signal?.aborted) return;
          setOverview(data);
        } else if (targetTab === "runs") {
          const data = await client.runs({ scope: "all" }, signal);
          if (!mounted.current || signal?.aborted) return;
          setRuns(data);
          setRunsError(null);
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
        const msg = errorText(cause);
        if (targetTab === "runs") {
          setRunsError(msg);
        }
        setError(msg);
        setStaleNotice(true);
      } finally {
        if (mounted.current && !signal?.aborted && targetTab === "runs") {
          setRunsLoading(false);
        }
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
    void loadTab(tab, controller.signal);

    const intervalMs = Math.max(POLL_INTERVAL_MS, pollIntervalMs);
    const timer = setInterval(() => {
      if (document.visibilityState === "hidden") return;
      void loadTab(tab, controller.signal);
    }, intervalMs);

    const onVisibility = () => {
      if (document.visibilityState === "visible") {
        void loadTab(tab, controller.signal);
      }
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", onVisibility);
      controller.abort();
    };
  }, [client, tab, pollIntervalMs, loadTab]);

  useEffect(() => {
    const onBlur = () => {
      windowBlurredRef.current = true;
    };
    const onFocus = () => {
      windowBlurredRef.current = false;
    };
    window.addEventListener("blur", onBlur);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("blur", onBlur);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  const restoreFocusAfterModal = useCallback(
    (hadFocusBeforeUnmount = document.hasFocus()) => {
      pendingFocusRestoreRef.current = { hadFocusBeforeUnmount };
      setFocusRestoreToken((prev) => prev + 1);
    },
    [],
  );

  useEffect(() => {
    const pending = pendingFocusRestoreRef.current;
    if (!pending || closePreview !== null) return;
    pendingFocusRestoreRef.current = null;
    const trigger = lastActionTriggerRef.current;
    lastActionTriggerRef.current = null;
    const canRestoreFocus =
      !windowBlurredRef.current &&
      (document.hasFocus() || pending.hadFocusBeforeUnmount);
    if (tab !== "runs" || !canRestoreFocus) return;
    if (trigger && trigger.isConnected) {
      trigger.focus();
      return;
    }
    const root = appShellRef.current;
    if (!root) return;
    const fallback =
      root.querySelector<HTMLElement>(
        ".sessions-list-pane [data-session-key]",
      ) ??
      root.querySelector<HTMLElement>(".sessions-list-pane") ??
      root.querySelector<HTMLElement>('[aria-label="刷新当前视图"]') ??
      root.querySelector<HTMLElement>("button");
    fallback?.focus();
  }, [focusRestoreToken, closePreview, tab]);

  const dismissCloseModal = useCallback(() => {
    const hadFocusBeforeUnmount = document.hasFocus();
    setClosePreview(null);
    setCloseCommitError(null);
    restoreFocusAfterModal(hadFocusBeforeUnmount);
  }, [restoreFocusAfterModal]);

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
        await Promise.all([loadTab(tab), swarmCtx.reloadCatalog()]);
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
    setSessionDetailLoading(true);
    setSessionDetailError(null);
    try {
      const detail = await client.session(sessionId);
      if (!mounted.current || seq !== inspectSeqRef.current) return;
      setSelectedSession(detail);
      setError(null);
    } catch (cause) {
      if (!mounted.current || seq !== inspectSeqRef.current) return;
      const msg = errorText(cause);
      setSessionDetailError(msg);
      setError(msg);
    } finally {
      if (mounted.current && seq === inspectSeqRef.current) {
        setSessionDetailLoading(false);
      }
    }
  };

  const handleSelectRunEntry = (entry: RunEntry) => {
    setSelectedRunKey(entry.key);
    setSelectedLog(null);
    setSessionDetailError(null);
    const targetId = entry.sessionId ?? entry.runId;
    if (targetId) {
      void inspectSession(targetId);
    } else {
      inspectSeqRef.current += 1;
      setSessionDetailLoading(false);
      setSelectedSession(null);
    }
  };

  const handleClearRunSelection = () => {
    inspectSeqRef.current += 1;
    setSelectedRunKey(null);
    setSelectedSession(null);
    setSessionDetailLoading(false);
    setSessionDetailError(null);
  };

  const handleRetrySelectedDetail = () => {
    const entry = runs?.items.find((item) => item.key === selectedRunKey);
    const targetId = entry?.sessionId ?? entry?.runId;
    if (targetId) {
      void inspectSession(targetId);
    }
  };

  const handleVerifyCloseStatus = async () => {
    if (!client || busy) return;
    setBusy(true);
    try {
      await loadTab("runs");
      const entry = runs?.items.find((item) => item.key === selectedRunKey);
      const targetId =
        entry?.sessionId ?? entry?.runId ?? lastCloseOp?.sessionId ?? null;
      if (targetId) {
        await inspectSession(targetId);
      }
    } finally {
      if (mounted.current) {
        setBusy(false);
      }
    }
  };

  const handleLoadMoreRuns = async () => {
    if (!client || !runs?.nextCursor || runsLoadingMore) return;
    setRunsLoadingMore(true);
    try {
      const nextPage = await client.runs({
        scope: "all",
        cursor: runs.nextCursor,
      });
      if (!mounted.current) return;
      setRuns((prev) => {
        if (!prev) return nextPage;
        const seen = new Set(prev.items.map((item) => item.key));
        const merged = [...prev.items];
        for (const item of nextPage.items) {
          if (!seen.has(item.key)) {
            seen.add(item.key);
            merged.push(item);
          }
        }
        return {
          ...nextPage,
          scope: "all",
          items: merged,
          counts: computeLoadedSampleCounts(merged),
          historyLimited: Boolean(
            nextPage.historyLimited || nextPage.nextCursor,
          ),
        };
      });
      setRunsError(null);
      setError(null);
    } catch (cause) {
      if (!mounted.current) return;
      const msg = errorText(cause);
      setRunsError(msg);
      setError(msg);
    } finally {
      if (mounted.current) {
        setRunsLoadingMore(false);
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
    action: ConsoleCloseAction,
    triggerEl?: HTMLElement | null,
  ) => {
    if (!client) return;
    if (triggerEl) {
      lastActionTriggerRef.current = triggerEl;
    } else if (!closePreview && document.activeElement instanceof HTMLElement) {
      lastActionTriggerRef.current = document.activeElement;
    }
    pendingFocusRestoreRef.current = null;
    windowBlurredRef.current = false;
    const matchedEntry = runs?.items.find(
      (item) => item.sessionId === sessionId || item.runId === sessionId,
    );
    const targetTitle = matchedEntry ? sessionPrimaryTitle(matchedEntry) : null;
    setBusy(true);
    setCloseCommitError(null);
    try {
      const preview = await client.closePreview({ sessionId, action });
      if (!mounted.current) return;
      setClosePreview({ action, data: preview, targetTitle });
      setError(null);
    } catch (cause) {
      if (!mounted.current) return;
      setError(errorText(cause));
    } finally {
      if (mounted.current) {
        setBusy(false);
      }
    }
  };

  const confirmCloseCommit = async (chosenAction?: ConsoleCloseAction) => {
    if (!client || !closePreview) return;
    const currentPreview = closePreview;
    const targetAction = chosenAction ?? currentPreview.action;
    const hadFocusAtCommit = document.hasFocus();
    setBusy(true);
    setCloseCommitError(null);
    try {
      let commitTicket = currentPreview.data.ticket;
      const expectedControlVersion = currentPreview.data.controlVersion;
      if (targetAction !== currentPreview.action) {
        const actionPreview = await client.closePreview({
          sessionId: currentPreview.data.target.sessionId,
          action: targetAction,
        });
        if (!mounted.current) return;
        commitTicket = actionPreview.ticket;
      }
      let op = await client.closeCommit({
        ticket: commitTicket,
        expectedControlVersion,
        confirmed: true,
      });
      const isMounted = () => mounted.current;
      if (!isMounted()) return;
      setLastCloseOp(op);
      setClosePreview(null);
      setError(null);
      for (let attempt = 0; attempt < 5 && op.status === "closing"; attempt++) {
        const res = await client.closeStatus(op.operationId);
        if (!isMounted()) return;
        op = res.operation;
        setLastCloseOp(op);
      }
      await loadTab("runs");
      restoreFocusAfterModal(hadFocusAtCommit);
    } catch (cause) {
      if (!mounted.current) return;
      const msg = errorText(cause);
      const code = extractConsoleErrorCode(cause);
      if (
        code === "CONSOLE_STALE_TARGET" ||
        code === "CONSOLE_CONFIRMATION_EXPIRED"
      ) {
        setCloseCommitError({ code, message: msg });
        setError(msg);
      } else if (code === "CONSOLE_FORBIDDEN") {
        setError(msg);
        setClosePreview(null);
        setCloseCommitError(null);
        restoreFocusAfterModal(hadFocusAtCommit);
      } else {
        const uncertainOp: CloseOperationResponse = {
          operationId: `unconfirmed-${String(Date.now())}`,
          sessionId: currentPreview.data.target.sessionId,
          runId: currentPreview.data.target.runId,
          action: targetAction,
          status: "uncertain",
          negotiation: null,
          outputCid: null,
          candidateOutputCid: null,
          processExited: false,
          historyState: "unknown",
          requestedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          error: `提交阶段连接中断，无法确认宿主是否已执行：${msg}。请点击「刷新核验状态」，切勿静默重放。`,
        };
        setLastCloseOp(uncertainOp);
        setError(msg);
        setClosePreview(null);
        setCloseCommitError(null);
        restoreFocusAfterModal(hadFocusAtCommit);
      }
    } finally {
      if (mounted.current) {
        setBusy(false);
      }
    }
  };

  const sampledLabel =
    [overview, runs, connections, storage, diagnostics].find(Boolean)
      ?.sampledAt ?? "—";

  return (
    <div className="console-app-shell" ref={appShellRef}>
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
              <span className={closeOpBadgeTone(lastCloseOp.status)}>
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
              {lastCloseOp.negotiation
                ? `outcome=${lastCloseOp.negotiation.outcome}${
                    lastCloseOp.negotiation.timeoutPhase
                      ? ` · timeoutPhase=${lastCloseOp.negotiation.timeoutPhase}`
                      : ""
                  }${
                    lastCloseOp.negotiation.appCode
                      ? ` · appCode=${lastCloseOp.negotiation.appCode}`
                      : ""
                  }${
                    lastCloseOp.negotiation.appReason
                      ? ` · appReason=${lastCloseOp.negotiation.appReason}`
                      : ""
                  } · `
                : ""}
              processExited={String(lastCloseOp.processExited)} · history=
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
              <div className="sessions-view-wrapper">
                <SessionsView
                  runs={runs}
                  runsScope={runsScope}
                  onSelectScope={(nextScope) => {
                    setRunsScope(nextScope);
                  }}
                  loading={runsLoading}
                  loadingMore={runsLoadingMore}
                  runsError={runsError}
                  staleNotice={staleNotice}
                  busy={busy}
                  selectedKey={selectedRunKey}
                  onSelectEntry={handleSelectRunEntry}
                  onCloseSelection={handleClearRunSelection}
                  selectedSession={selectedSession}
                  sessionDetailLoading={sessionDetailLoading}
                  sessionDetailError={sessionDetailError}
                  closeModalOpen={Boolean(closePreview)}
                  lastCloseOp={lastCloseOp}
                  onRetryRuns={() => void loadTab("runs")}
                  onLoadMore={() => void handleLoadMoreRuns()}
                  onRetryDetail={handleRetrySelectedDetail}
                  onVerifyStatus={() => void handleVerifyCloseStatus()}
                  onOpenLogs={(runId) => void loadLog(runId, "stdout", 0)}
                  onRequestClose={(sessionId, action, triggerEl) =>
                    void requestClosePreview(sessionId, action, triggerEl)
                  }
                  embedClient={embedClient}
                  theme={theme}
                  {...(embedLimits ? { embedLimits } : {})}
                />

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
              </div>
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
        <CloseConfirmDialog
          action={closePreview.action}
          preview={closePreview.data}
          targetTitle={closePreview.targetTitle}
          busy={busy}
          commitError={closeCommitError}
          onCancel={dismissCloseModal}
          onConfirm={(chosenAction) => void confirmCloseCommit(chosenAction)}
          onSwitchAction={(nextAction) =>
            void requestClosePreview(
              closePreview.data.target.sessionId,
              nextAction,
            )
          }
          onRepreview={() =>
            void requestClosePreview(
              closePreview.data.target.sessionId,
              closePreview.action,
            )
          }
        />
      )}
    </div>
  );
}
