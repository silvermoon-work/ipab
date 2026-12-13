import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  formatBytes,
  safeLoopbackHref,
  shortCid,
  type CloseOperationResponse,
  type ClosePreviewResponse,
  type ConnectionsResponse,
  type ConsoleClientPort,
  type ConsoleTab,
  type DiagnosticsResponse,
  type InitialConsoleBootstrap,
  type LogPageResponse,
  type OverviewResponse,
  type RunsResponse,
  type SessionDetailResponse,
  type StorageResponse,
  type SwarmAvailability,
  type SwarmCatalogEntry,
} from "./model.js";
import { SwarmSelectionProvider, useSelectedSwarm } from "./swarm-context.js";

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export const POLL_INTERVAL_MS = 3_000;

interface ConsoleAppProps {
  readonly initial: InitialConsoleBootstrap;
  readonly client?: ConsoleClientPort;
  readonly pollIntervalMs?: number;
}

const TABS: readonly { readonly id: ConsoleTab; readonly label: string }[] = [
  { id: "overview", label: "Overview" },
  { id: "runs", label: "Runs & Sessions" },
  { id: "connections", label: "Connections" },
  { id: "storage", label: "Storage & Retention" },
  { id: "diagnostics", label: "Diagnostics" },
];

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

function availabilityLabel(
  availability: SwarmAvailability,
  transport: SwarmCatalogEntry["transport"],
): string {
  if (availability === "available") {
    return transport === "local" ? "本机可用" : "已连接";
  }
  if (availability === "stale") return "观测过期";
  if (availability === "unobserved") return "尚未观测";
  if (availability === "offline") return "离线";
  if (availability === "unauthorized") return "无权限";
  if (availability === "unsupported") return "暂不支持";
  return "探测异常";
}

function availabilityTone(availability: SwarmAvailability): string {
  if (availability === "available") return "badge badge-ok";
  if (availability === "stale" || availability === "unsupported") {
    return "badge badge-warn";
  }
  if (
    availability === "offline" ||
    availability === "unauthorized" ||
    availability === "error"
  ) {
    return "badge badge-danger";
  }
  return "badge badge-muted";
}

function transportLabel(transport: SwarmCatalogEntry["transport"]): string {
  if (transport === "local") return "本机 local";
  if (transport === "hub") return "Hub";
  return "Legacy";
}

function formatSwarmOptionLabel(
  entry: SwarmCatalogEntry,
  duplicateNames: ReadonlySet<string>,
): string {
  if (entry.transport === "local") {
    return "local（本机空间）";
  }
  if (!entry.alias) {
    return `(未命名) · ${entry.transport} · ${entry.disambiguator}`;
  }
  if (duplicateNames.has(entry.displayName)) {
    return `${entry.displayName} · ${entry.transport} · ${entry.disambiguator}`;
  }
  return `${entry.displayName} · ${entry.transport}`;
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
}: ConsoleAppProps) {
  const swarmCtx = useSelectedSwarm();
  const swarmSelectRef = useRef<HTMLSelectElement | null>(null);
  const [tab, setTab] = useState<ConsoleTab>(initial.config.defaultTab);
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

  const loadTab = useCallback(
    async (
      targetTab: ConsoleTab,
      targetScope: "active" | "attention" | "history",
      signal?: AbortSignal,
    ) => {
      if (!client) return;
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
    if (!client) return;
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

  const duplicateDisplayNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of swarmCtx.catalog) {
      counts.set(item.displayName, (counts.get(item.displayName) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [name, count] of counts) {
      if (count > 1) dups.add(name);
    }
    return dups;
  }, [swarmCtx.catalog]);

  const focusSwarmSwitcher = () => {
    swarmSelectRef.current?.focus();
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
    setBusy(true);
    try {
      const detail = await client.session(sessionId);
      setSelectedSession(detail);
      setSelectedLog(null);
      setError(null);
    } catch (cause) {
      setError(errorText(cause));
    } finally {
      setBusy(false);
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
    <div className="console-shell">
      <aside className="console-rail" aria-label="Console Views">
        <div className="rail-brand">
          <div className="brand-mark" aria-hidden="true">
            IC
          </div>
          <div>
            <h1 className="brand-title">{initial.config.title}</h1>
            <p className="brand-sub">Read-only observer &amp; verified close</p>
          </div>
        </div>
        <nav className="rail-nav" role="tablist" aria-orientation="vertical">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              role="tab"
              aria-selected={tab === item.id}
              className={
                tab === item.id ? "nav-item nav-item-active" : "nav-item"
              }
              onClick={() => {
                setTab(item.id);
              }}
            >
              {item.label}
            </button>
          ))}
        </nav>
        <div className="rail-foot">
          <p className="rail-note">
            Built-in App Bundle · Exact CID grant · No Daemon token in browser
          </p>
        </div>
      </aside>

      <main className="console-main">
        <header className="console-bar">
          <div className="bar-meta">
            <span className="badge badge-ok">Read-only default</span>
            <span className="mono meta-time">Sampled: {sampledLabel}</span>
            {staleNotice && (
              <span className="badge badge-warn">
                Showing last known (stale)
              </span>
            )}
          </div>
          <div className="bar-actions">
            <button
              type="button"
              className="btn btn-primary"
              disabled={!client || busy}
              onClick={() => void handleManualRefresh()}
            >
              {busy
                ? "Refreshing…"
                : tab === "connections"
                  ? "Probe Hubs"
                  : "Refresh"}
            </button>
          </div>
        </header>

        <section className="swarm-bar" aria-label="Swarm Switcher">
          <label className="swarm-bar-label" htmlFor="console-swarm-select">
            当前 Swarm
          </label>
          <select
            ref={swarmSelectRef}
            id="console-swarm-select"
            className="swarm-select"
            value={swarmCtx.selectedIdentityKey ?? ""}
            disabled={!client && swarmCtx.catalog.length === 0}
            onChange={(event) => {
              const nextKey = event.target.value;
              if (nextKey) {
                void swarmCtx.selectSwarm(nextKey);
              }
            }}
          >
            {swarmCtx.selectedIdentityKey === null && (
              <option value="" disabled>
                — 请选择 Swarm —
              </option>
            )}
            {swarmCtx.catalog.map((entry) => (
              <option key={entry.identityKey} value={entry.identityKey}>
                {formatSwarmOptionLabel(entry, duplicateDisplayNames)}
              </option>
            ))}
          </select>
          {swarmCtx.selectionState === "loading" ? (
            <span className="badge badge-muted">加载状态中…</span>
          ) : swarmCtx.selectedSwarm ? (
            <span
              className={availabilityTone(swarmCtx.selectedSwarm.availability)}
            >
              {availabilityLabel(
                swarmCtx.selectedSwarm.availability,
                swarmCtx.selectedSwarm.transport,
              )}
            </span>
          ) : (
            <span className="badge badge-warn">未选择有效空间</span>
          )}
          {swarmCtx.selectionState === "catalog-error" ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={!client || swarmCtx.busy}
              onClick={() => void swarmCtx.reloadCatalog()}
            >
              {swarmCtx.busy ? "加载中…" : "重试加载目录"}
            </button>
          ) : swarmCtx.selectedSwarm?.transport === "hub" ? (
            <button
              type="button"
              className="btn btn-ghost"
              disabled={!client || swarmCtx.busy}
              onClick={() => void swarmCtx.retrySelectedSwarm()}
            >
              {swarmCtx.busy ? "探测中…" : "探测连接 / 重试"}
            </button>
          ) : (
            <button
              type="button"
              className="btn btn-ghost"
              disabled={!client || swarmCtx.busy}
              onClick={() => void swarmCtx.reloadCatalog()}
            >
              {swarmCtx.busy ? "刷新中…" : "刷新目录"}
            </button>
          )}
        </section>

        {swarmCtx.selectionState === "catalog-error" && (
          <div className="alert-banner alert-banner-row" role="alert">
            <span>
              <strong>Swarm 目录加载失败：</strong>
              {swarmCtx.catalogError ?? "无法读取本机 Swarm 登记目录。"}
            </span>
            <button
              type="button"
              className="btn btn-primary"
              disabled={!client || swarmCtx.busy}
              onClick={() => void swarmCtx.reloadCatalog()}
            >
              重试加载目录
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
                className="btn btn-ghost"
                onClick={swarmCtx.dismissNotice}
              >
                关闭提示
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
                className="btn btn-ghost"
                onClick={swarmCtx.dismissNotice}
              >
                关闭提示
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
                className="btn btn-ghost"
                onClick={() => {
                  setLastCloseOp(null);
                }}
              >
                Dismiss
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

        {tab === "overview" && (
          <>
            <article
              className="panel swarm-scope-panel"
              aria-label="Current Swarm Scope"
            >
              <header className="panel-head">
                <div className="badge-row">
                  <h2>当前 Swarm 空间</h2>
                  <span className="badge swarm-scope-badge">
                    当前 Swarm 作用域
                  </span>
                </div>
                {swarmCtx.selectionState === "loading" ? (
                  <span className="badge badge-muted">加载状态中…</span>
                ) : swarmCtx.selectedSwarm ? (
                  <span
                    className={availabilityTone(
                      swarmCtx.selectedSwarm.availability,
                    )}
                  >
                    {availabilityLabel(
                      swarmCtx.selectedSwarm.availability,
                      swarmCtx.selectedSwarm.transport,
                    )}
                  </span>
                ) : (
                  <span className="badge badge-warn">未选择</span>
                )}
              </header>
              {swarmCtx.selectionState === "loading" ? (
                <p className="muted">
                  正在加载所选空间
                  {swarmCtx.selectedSwarm
                    ? ` ${swarmCtx.selectedSwarm.displayName} `
                    : " "}
                  的最新状态…
                </p>
              ) : swarmCtx.selectedSwarm ? (
                <>
                  <dl className="metric-grid">
                    <div>
                      <dt>空间名称 / 来源</dt>
                      <dd className="swarm-detail-value">
                        {swarmCtx.selectedSwarm.displayName} ·{" "}
                        {transportLabel(swarmCtx.selectedSwarm.transport)}
                      </dd>
                    </div>
                    <div>
                      <dt>身份标识</dt>
                      <dd className="mono swarm-detail-value">
                        {swarmCtx.selectedSwarm.disambiguator}
                      </dd>
                    </div>
                    {swarmCtx.selectedSwarm.url && (
                      <div>
                        <dt>URL</dt>
                        <dd className="mono swarm-detail-value">
                          {swarmCtx.selectedSwarm.url}
                        </dd>
                      </div>
                    )}
                    {swarmCtx.selectedSwarm.owner && (
                      <div>
                        <dt>Owner</dt>
                        <dd className="mono swarm-detail-value">
                          {swarmCtx.selectedSwarm.owner}
                        </dd>
                      </div>
                    )}
                    {swarmCtx.selectedSwarm.swarmId && (
                      <div>
                        <dt>Swarm ID</dt>
                        <dd className="mono swarm-detail-value">
                          {swarmCtx.selectedSwarm.swarmId}
                        </dd>
                      </div>
                    )}
                    {swarmCtx.selectedSwarm.transport === "hub" && (
                      <>
                        <div>
                          <dt>Last Seq / HEAD</dt>
                          <dd className="mono swarm-detail-value">
                            seq={String(swarmCtx.selectedSwarm.lastSeq ?? "—")}{" "}
                            · {shortCid(swarmCtx.selectedSwarm.lastHeadCid)}
                          </dd>
                        </div>
                        <div>
                          <dt>最近观测时间</dt>
                          <dd className="mono swarm-detail-value">
                            {swarmCtx.selectedSwarm.observedAt ?? "尚未观测"}
                          </dd>
                        </div>
                      </>
                    )}
                  </dl>
                  {swarmCtx.selectedSwarm.transport === "local" && (
                    <p className="footnote">
                      本机空间 · 可用（read: ok / write:
                      ok）。仅影响当前视口浏览范围，不修改 CLI 默认值。
                    </p>
                  )}
                  {swarmCtx.selectedSwarm.transport === "legacy" && (
                    <div className="sub-block">
                      <p className="footnote">
                        该空间属于既有配置 URL 登记来源（Legacy），当前不支持
                        Hub 主动探测。
                      </p>
                      <div className="row-actions">
                        <button
                          type="button"
                          className="btn btn-ghost"
                          onClick={focusSwarmSwitcher}
                        >
                          另选空间
                        </button>
                      </div>
                    </div>
                  )}
                  {swarmCtx.selectedSwarm.transport === "hub" && (
                    <div className="sub-block">
                      <div className="badge-row">
                        <span
                          className={badgeTone(
                            swarmCtx.selectedSwarm.reachability,
                          )}
                        >
                          reach:{swarmCtx.selectedSwarm.reachability}
                        </span>
                        <span
                          className={badgeTone(swarmCtx.selectedSwarm.trust)}
                        >
                          trust:{swarmCtx.selectedSwarm.trust}
                        </span>
                        <span
                          className={badgeTone(swarmCtx.selectedSwarm.read)}
                        >
                          read:{swarmCtx.selectedSwarm.read}
                        </span>
                        <span
                          className={badgeTone(swarmCtx.selectedSwarm.write)}
                        >
                          write:{swarmCtx.selectedSwarm.write}
                        </span>
                        {swarmCtx.selectedSwarm.availability === "stale" && (
                          <span className="badge badge-warn">已过期</span>
                        )}
                      </div>
                      {swarmCtx.selectedSwarm.availability === "unobserved" && (
                        <p className="footnote">
                          被动视图不会自动连网探测远端 Hub；请点击「探测连接 /
                          重试」以执行只读验证。
                        </p>
                      )}
                      {swarmCtx.selectedSwarm.availability === "stale" && (
                        <p className="footnote">
                          上次观测结果已过期，以下数据为上次记录；可点击「探测连接
                          / 重试」刷新。
                        </p>
                      )}
                      {(swarmCtx.selectedSwarm.availability === "offline" ||
                        swarmCtx.selectedSwarm.availability ===
                          "unauthorized" ||
                        swarmCtx.selectedSwarm.availability === "error") && (
                        <p className="footnote mono">
                          不可用原因：
                          {swarmCtx.selectedSwarm.errorCode ?? "PROBE_FAILED"}
                          {swarmCtx.selectedSwarm.errorMessage
                            ? ` — ${swarmCtx.selectedSwarm.errorMessage}`
                            : ""}
                        </p>
                      )}
                      <div className="row-actions sub-block">
                        <button
                          type="button"
                          className="btn btn-primary"
                          disabled={!client || swarmCtx.busy}
                          onClick={() => void swarmCtx.retrySelectedSwarm()}
                        >
                          {swarmCtx.busy ? "探测中…" : "探测连接 / 重试"}
                        </button>
                        <button
                          type="button"
                          className="btn btn-ghost"
                          onClick={focusSwarmSwitcher}
                        >
                          另选空间
                        </button>
                      </div>
                    </div>
                  )}
                </>
              ) : (
                <div className="sub-block">
                  <p className="muted">
                    {swarmCtx.selectionNotice ??
                      "当前未选择有效 Swarm，请在上方切换器中选择空间。"}
                  </p>
                  <div className="row-actions">
                    {swarmCtx.selectionState === "catalog-error" ? (
                      <button
                        type="button"
                        className="btn btn-primary"
                        disabled={!client || swarmCtx.busy}
                        onClick={() => void swarmCtx.reloadCatalog()}
                      >
                        重试加载目录
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-primary"
                        onClick={focusSwarmSwitcher}
                      >
                        选择空间
                      </button>
                    )}
                  </div>
                </div>
              )}
            </article>

            <section className="panel-grid" aria-label="System Overview">
              <article className="panel">
                <header className="panel-head">
                  <h2>Runs &amp; Sessions</h2>
                  <div className="badge-row">
                    <span className="badge global-scope-badge">
                      本机全局范围
                    </span>
                    <span className={badgeTone(overview?.runs.completeness)}>
                      {overview?.runs.completeness ?? "unknown"}
                    </span>
                  </div>
                </header>
                {overview?.runs.value ? (
                  <dl className="metric-list">
                    <div>
                      <dt>Active runs / sessions</dt>
                      <dd className="mono">
                        {overview.runs.value.activeCount}
                      </dd>
                    </div>
                    <div>
                      <dt>Registry sessions</dt>
                      <dd className="mono">
                        {overview.runs.value.sessionsCount}
                      </dd>
                    </div>
                    <div>
                      <dt>Recent history</dt>
                      <dd className="mono">
                        {overview.runs.value.historySampleCount}
                      </dd>
                    </div>
                  </dl>
                ) : (
                  <p className="muted">
                    {overview?.runs.error?.message ??
                      "No overview sampled yet."}
                  </p>
                )}
                <p className="footnote">
                  Coverage: current Daemon + Session Registry + local history
                  SQLite; external unmanaged OS processes are not enumerated.
                </p>
              </article>

              <article className="panel">
                <header className="panel-head">
                  <h2>Connections</h2>
                  <div className="badge-row">
                    <span className="badge global-scope-badge">
                      本机全局范围
                    </span>
                    <span
                      className={badgeTone(overview?.connections.completeness)}
                    >
                      {overview?.connections.stale ? "stale" : "observed"}
                    </span>
                  </div>
                </header>
                {overview?.connections.value ? (
                  <dl className="metric-list">
                    <div>
                      <dt>Registered sources</dt>
                      <dd className="mono">
                        {overview.connections.value.total}
                      </dd>
                    </div>
                    <div>
                      <dt>Unhealthy</dt>
                      <dd className="mono">
                        {overview.connections.value.unhealthy}
                      </dd>
                    </div>
                    <div>
                      <dt>Stale</dt>
                      <dd className="mono">
                        {overview.connections.value.stale}
                      </dd>
                    </div>
                  </dl>
                ) : (
                  <p className="muted">
                    {overview?.connections.error?.message ??
                      "Connections unavailable."}
                  </p>
                )}
                <p className="footnote">
                  Passive views never connect to remote Hubs; use Connections →
                  Probe Hubs for explicit read-only verification.
                </p>
              </article>

              <article className="panel">
                <header className="panel-head">
                  <h2>Storage &amp; Retention</h2>
                  <div className="badge-row">
                    <span className="badge global-scope-badge">
                      本机全局范围
                    </span>
                    <span className={badgeTone(overview?.storage.completeness)}>
                      {overview?.storage.completeness ?? "unknown"}
                    </span>
                  </div>
                </header>
                {overview?.storage.value ? (
                  <dl className="metric-list">
                    <div>
                      <dt>Cached local blocks</dt>
                      <dd className="mono">
                        {formatBytes(overview.storage.value.cachedBytes)}
                      </dd>
                    </div>
                    <div>
                      <dt>Pinned closure</dt>
                      <dd className="mono">
                        {formatBytes(overview.storage.value.pinnedBytes)}
                      </dd>
                    </div>
                    <div>
                      <dt>Total protected</dt>
                      <dd className="mono">
                        {formatBytes(overview.storage.value.protectedBytes)}
                      </dd>
                    </div>
                    <div>
                      <dt>Reclaimable</dt>
                      <dd className="mono">unknown (not estimated)</dd>
                    </div>
                  </dl>
                ) : (
                  <p className="muted">
                    {overview?.storage.error?.message ?? "Storage unavailable."}
                  </p>
                )}
              </article>

              <article className="panel">
                <header className="panel-head">
                  <h2>Write Conflicts &amp; Sync</h2>
                  <div className="badge-row">
                    <span className="badge global-scope-badge">
                      本机全局范围
                    </span>
                    <span
                      className={badgeTone(overview?.diagnostics.completeness)}
                    >
                      {overview?.diagnostics.completeness ?? "unknown"}
                    </span>
                  </div>
                </header>
                {overview?.diagnostics.value ? (
                  <dl className="metric-list">
                    <div>
                      <dt>Retained events</dt>
                      <dd className="mono">
                        {overview.diagnostics.value.totalRetained}
                      </dd>
                    </div>
                    <div>
                      <dt>Recent PATH_CONFLICT</dt>
                      <dd className="mono">
                        {overview.diagnostics.value.recentConflicts}
                      </dd>
                    </div>
                    <div>
                      <dt>Coverage start</dt>
                      <dd className="mono">
                        {overview.diagnostics.value.coverageStart ?? "none yet"}
                      </dd>
                    </div>
                  </dl>
                ) : (
                  <p className="muted">
                    {overview?.diagnostics.error?.message ??
                      "Diagnostics unavailable."}
                  </p>
                )}
              </article>
            </section>
          </>
        )}

        {tab === "runs" && (
          <section className="panel" aria-label="Runs and Sessions">
            <header className="panel-head">
              <div className="badge-row">
                <h2>Runs &amp; Sessions</h2>
                <span className="badge global-scope-badge">本机全局范围</span>
              </div>
              <div className="segmented" role="group" aria-label="Run scope">
                <button
                  type="button"
                  className={
                    runsScope === "active" ? "btn btn-primary" : "btn btn-ghost"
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
                      ? "btn btn-primary"
                      : "btn btn-ghost"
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
                      ? "btn btn-primary"
                      : "btn btn-ghost"
                  }
                  onClick={() => {
                    setRunsScope("history");
                  }}
                >
                  History
                </button>
              </div>
            </header>
            <p className="scope-note">
              反映本机 Daemon 全局运行与 Session 记录，不受当前所选 Swarm 过滤。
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
                              {item.sessionId ?? "no-session"} ({item.origin})
                            </div>
                          </td>
                          <td>
                            <span className={badgeTone(item.phase)}>
                              {item.phase === "session-only"
                                ? "No Run history"
                                : item.phase}
                            </span>
                            {item.sessionStatus && (
                              <span className={badgeTone(item.sessionStatus)}>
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
                              submitted={String(item.submitted ?? "unknown")}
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

            {selectedSession && (
              <div className="drawer" aria-label="Session Detail">
                <header className="panel-head">
                  <h3>Session {selectedSession.session.sessionId}</h3>
                  <button
                    type="button"
                    className="btn btn-ghost"
                    onClick={() => {
                      setSelectedSession(null);
                    }}
                  >
                    Close panel
                  </button>
                </header>
                <p className="mono">
                  status={selectedSession.session.status} · mode=
                  {selectedSession.session.mode} · origin=
                  {selectedSession.session.origin} · pid=
                  {String(selectedSession.session.pid ?? "unknown")} · alive=
                  {String(selectedSession.session.processAlive ?? "unknown")} ·
                  source={selectedSession.session.metadataSource}
                </p>
                {selectedSession.session.reason && (
                  <p className="mono">
                    reason={selectedSession.session.reason.code} · observed by{" "}
                    {selectedSession.session.reason.source} at{" "}
                    {selectedSession.session.reason.observedAt} · exit=
                    {String(
                      selectedSession.session.reason.exitCode ?? "unknown",
                    )}{" "}
                    · signal={selectedSession.session.reason.signal ?? "none"}
                  </p>
                )}
                <div className="row-actions">
                  {selectedSession.session.allowedCloseActions.map((opt) => (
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
                          selectedSession.session.sessionId,
                          opt.action,
                        )
                      }
                    >
                      {opt.label}
                    </button>
                  ))}
                  {selectedSession.session.allowedCloseActions.length === 0 && (
                    <span className="muted">
                      No controlled close actions available for this state.
                    </span>
                  )}
                </div>
                {selectedSession.session.checkpoints.length > 0 && (
                  <div className="sub-block">
                    <h4>
                      Observed Checkpoints (not final submission or durable pin)
                    </h4>
                    <ul className="plain-list mono">
                      {selectedSession.session.checkpoints.map((cp) => (
                        <li key={`${cp.bundleCid}:${cp.revision}`}>
                          rev {cp.revision} · {shortCid(cp.bundleCid)} ·{" "}
                          {cp.createdAt}
                        </li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>
            )}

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
                      className="btn btn-ghost"
                      onClick={() => {
                        setSelectedLog(null);
                      }}
                    >
                      Close logs
                    </button>
                  </div>
                </header>
                <p className="footnote">
                  Known secrets and Bearer patterns are redacted, but raw App
                  output may still contain sensitive domain data.
                </p>
                <pre className="log-box">
                  {selectedLog.page.state === "ok"
                    ? selectedLog.page.text || "(empty)"
                    : `State: ${selectedLog.page.state}${selectedLog.page.error ? ` (${selectedLog.page.error})` : ""}`}
                </pre>
              </div>
            )}
          </section>
        )}

        {tab === "connections" && (
          <section className="panel" aria-label="Connections">
            <header className="panel-head">
              <div className="badge-row">
                <h2>Swarm &amp; Hub Connections</h2>
                <span className="badge global-scope-badge">本机全局范围</span>
              </div>
              <span className="muted mono">
                Observed: {connections?.observedAt ?? "not yet probed"}
              </span>
            </header>
            <p className="scope-note">
              反映本机 Daemon 全局观测的全部已登记连接，不受当前所选 Swarm
              过滤。
            </p>
            {!connections ? (
              <p className="muted">Loading connections…</p>
            ) : connections.items.length === 0 ? (
              <p className="muted">No Swarm or Hub registrations found.</p>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Source / Alias</th>
                      <th>Layers (Reach / Trust / Read / Write)</th>
                      <th>Last Known HEAD / Seq</th>
                      <th>Freshness / Error</th>
                    </tr>
                  </thead>
                  <tbody>
                    {connections.items.map((item) => {
                      const isSelected =
                        item.identityKey === swarmCtx.selectedIdentityKey;
                      return (
                        <tr
                          key={item.identityKey}
                          className={isSelected ? "row-selected" : undefined}
                        >
                          <td>
                            <div className="badge-row">
                              <strong>{item.alias ?? "(unnamed)"}</strong>
                              {isSelected && (
                                <span className="badge swarm-scope-badge">
                                  当前选中
                                </span>
                              )}
                            </div>
                            <div className="muted mono">
                              {item.transport}
                              {item.url ? ` · ${item.url}` : ""}
                            </div>
                          </td>
                          <td>
                            <div className="badge-row">
                              <span className={badgeTone(item.reachability)}>
                                reach:{item.reachability}
                              </span>
                              <span className={badgeTone(item.trust)}>
                                trust:{item.trust}
                              </span>
                              <span className={badgeTone(item.read)}>
                                read:{item.read}
                              </span>
                              <span className={badgeTone(item.write)}>
                                write:{item.write}
                              </span>
                            </div>
                          </td>
                          <td className="mono">
                            <div>seq={String(item.lastSeq ?? "—")}</div>
                            <div>{shortCid(item.lastHeadCid)}</div>
                          </td>
                          <td>
                            <span
                              className={
                                item.stale
                                  ? "badge badge-warn"
                                  : "badge badge-ok"
                              }
                            >
                              {item.stale ? "stale" : "fresh"}
                            </span>
                            {item.errorCode && (
                              <div className="muted mono">
                                {item.errorCode}: {item.errorMessage}
                              </div>
                            )}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}

        {tab === "storage" && (
          <section className="panel" aria-label="Storage and Retention">
            <header className="panel-head">
              <div className="badge-row">
                <h2>Storage &amp; Retention Attribution</h2>
                <span className="badge global-scope-badge">本机全局范围</span>
              </div>
              <span className={badgeTone(storage?.completeness)}>
                {storage?.completeness ?? "loading"}
              </span>
            </header>
            <p className="scope-note">
              反映本机 Store 全局占用与保留归属，不受当前所选 Swarm 过滤。
            </p>
            {!storage ? (
              <p className="muted">Loading local retention observation…</p>
            ) : (
              <>
                <dl className="metric-grid">
                  <div>
                    <dt>Cached local blocks</dt>
                    <dd className="mono">
                      {formatBytes(storage.storage.cachedBytes)}
                    </dd>
                  </div>
                  <div>
                    <dt>Pinned closure</dt>
                    <dd className="mono">
                      {formatBytes(storage.storage.pinnedBytes)}
                    </dd>
                  </div>
                  <div>
                    <dt>Total protected union</dt>
                    <dd className="mono">
                      {formatBytes(storage.storage.protectedBytes)}
                    </dd>
                  </div>
                  <div>
                    <dt>Reclaimable</dt>
                    <dd className="mono">unknown (null)</dd>
                  </div>
                  <div>
                    <dt>Temp protection (intents / stages)</dt>
                    <dd className="mono">
                      {formatBytes(
                        storage.storage.tempProtection.uniqueLocalBytes,
                      )}{" "}
                      ({storage.storage.tempProtection.intentRoots} intents,{" "}
                      {storage.storage.tempProtection.stagedBlocks} stages)
                    </dd>
                  </div>
                  <div>
                    <dt>Host built-in CARs (separate)</dt>
                    <dd className="mono">
                      {storage.storage.hostBuiltin.count} apps (
                      {formatBytes(storage.storage.hostBuiltin.totalBlockBytes)}
                      )
                    </dd>
                  </div>
                </dl>
                <p className="footnote">{storage.storage.overlapNote}</p>
                <p className="footnote">{storage.storage.reclaimableNote}</p>
                {!storage.storage.complete && (
                  <div className="alert-banner" role="alert">
                    Partial observation ({storage.storage.incompleteReason}):
                    reported bytes are lower bounds, not complete totals.
                  </div>
                )}
                <div className="table-wrap">
                  <table className="data-table">
                    <thead>
                      <tr>
                        <th>Owner</th>
                        <th>Category / Lifecycle</th>
                        <th>Roots (Rec / Dir)</th>
                        <th>Unique Local Bytes</th>
                        <th>Completeness</th>
                      </tr>
                    </thead>
                    <tbody>
                      {storage.storage.owners.map((owner) => (
                        <tr key={owner.ownerId}>
                          <td className="mono">{owner.ownerId}</td>
                          <td>
                            <span className="badge badge-muted">
                              {owner.category}
                            </span>{" "}
                            <span className="muted">{owner.lifecycle}</span>
                          </td>
                          <td className="mono">
                            {owner.recursiveRoots.length} /{" "}
                            {owner.directRoots.length}
                          </td>
                          <td className="mono">
                            {formatBytes(owner.uniqueLocalBytes)}
                          </td>
                          <td>
                            <span
                              className={
                                owner.complete
                                  ? "badge badge-ok"
                                  : "badge badge-warn"
                              }
                            >
                              {owner.complete
                                ? "complete"
                                : `missing (${owner.missingBlocks.length})`}
                            </span>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </>
            )}
          </section>
        )}

        {tab === "diagnostics" && (
          <section className="panel" aria-label="Conflict Diagnostics">
            <header className="panel-head">
              <div className="badge-row">
                <h2>Write Conflicts &amp; Sync Diagnostics</h2>
                <span className="badge global-scope-badge">本机全局范围</span>
              </div>
              <span className="muted mono">
                Coverage start: {diagnostics?.coverageStart ?? "none"} ·
                Retained: {diagnostics?.totalRetained ?? 0}
              </span>
            </header>
            <p className="scope-note">
              反映本机 Daemon 全局写入冲突与同步诊断，不受当前所选 Swarm 过滤。
            </p>
            {!diagnostics ? (
              <p className="muted">Loading diagnostics journal…</p>
            ) : diagnostics.items.length === 0 ? (
              <p className="muted">
                No write or conflict events recorded since coverage start.
              </p>
            ) : (
              <div className="table-wrap">
                <table className="data-table">
                  <thead>
                    <tr>
                      <th>Time / Source</th>
                      <th>Status / Operation</th>
                      <th>Path &amp; Expected / Actual CID</th>
                      <th>Seq / HEAD / Merge Evidence</th>
                    </tr>
                  </thead>
                  <tbody>
                    {diagnostics.items.map((ev) => (
                      <tr key={ev.eventId}>
                        <td className="mono">
                          <div>{ev.observedAt}</div>
                          <div className="muted">
                            {ev.source} ·{" "}
                            {ev.swarm.alias ?? ev.swarm.url ?? "—"}
                          </div>
                        </td>
                        <td>
                          <span className={badgeTone(ev.status)}>
                            {ev.status}
                          </span>{" "}
                          <span className="mono">{ev.operation}</span>
                          {ev.code && (
                            <div className="muted mono">{ev.code}</div>
                          )}
                        </td>
                        <td className="mono">
                          <div>path: {ev.path ?? "—"}</div>
                          <div>
                            exp: {shortCid(ev.expectedCid)} · act:{" "}
                            {shortCid(ev.actualCid)}
                          </div>
                        </td>
                        <td className="mono">
                          <div>
                            seq={String(ev.seq ?? "—")} · {shortCid(ev.headCid)}
                          </div>
                          <div className="muted">
                            auto-merge: {ev.mergeEvidence}
                          </div>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        )}
      </main>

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
