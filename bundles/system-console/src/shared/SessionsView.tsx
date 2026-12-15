import { useEffect, useMemo, useRef, useState } from "react";
import { RefreshCw, Search, X } from "lucide-react";
import type {
  EmbedLimitsConfig,
  EmbedSessionSnapshot,
  EmbedTheme,
} from "@ipab/mcp-apps-sdk/view";
import type {
  CloseOperationResponse,
  ConsoleClientPort,
  ConsoleCloseAction,
  ConsoleEmbedClientPort,
  RunEntry,
  RunScope,
  RunsResponse,
  SessionDetailResponse,
  SessionNoteSnapshot,
} from "./model.js";
import { SessionInspector } from "./SessionInspector.js";
import {
  buildDisambiguatorMap,
  computeLoadedSampleCounts,
  deriveRuntimeStatus,
  deriveSaveOutputStatus,
  formatExactTimestamp,
  formatLaunchCommand,
  formatRelativeTime,
  isHistoryEntry,
  matchesRunScope,
  matchesSessionQuery,
  sessionPrimaryTitle,
  sessionSecondaryContext,
  toneBadgeClass,
} from "./sessions-model.js";

function useIsNarrowViewport(breakpointPx = 760): boolean {
  const [narrow, setNarrow] = useState<boolean>(() => {
    if (typeof window === "undefined") return false;
    if (typeof window.matchMedia === "function") {
      const mql = window.matchMedia(`(max-width: ${breakpointPx}px)`);
      if (mql.matches) return true;
    }
    return window.innerWidth <= breakpointPx;
  });

  useEffect(() => {
    if (typeof window === "undefined") return;
    const update = () => {
      const byMedia =
        typeof window.matchMedia === "function"
          ? window.matchMedia(`(max-width: ${breakpointPx}px)`).matches
          : false;
      setNarrow(byMedia || window.innerWidth <= breakpointPx);
    };
    const mql =
      typeof window.matchMedia === "function"
        ? window.matchMedia(`(max-width: ${breakpointPx}px)`)
        : null;
    mql?.addEventListener("change", update);
    window.addEventListener("resize", update);
    return () => {
      mql?.removeEventListener("change", update);
      window.removeEventListener("resize", update);
    };
  }, [breakpointPx]);

  return narrow;
}

const SCOPE_TABS: readonly { readonly id: RunScope; readonly label: string }[] =
  [
    { id: "all", label: "全部" },
    { id: "active", label: "进行中" },
    { id: "attention", label: "需关注" },
    { id: "history", label: "已结束" },
  ];

const STALE_THRESHOLD_MS = 5 * 60 * 1000;

export interface SessionsViewProps {
  readonly runs: RunsResponse | null;
  readonly runsScope: RunScope;
  readonly onSelectScope: (scope: RunScope) => void;
  readonly loading: boolean;
  readonly loadingMore: boolean;
  readonly runsError: string | null;
  readonly staleNotice: boolean;
  readonly busy: boolean;
  readonly selectedKey: string | null;
  readonly onSelectEntry: (entry: RunEntry) => void;
  readonly onCloseSelection?: () => void;
  readonly selectedSession: SessionDetailResponse | null;
  readonly sessionDetailLoading: boolean;
  readonly sessionDetailError: string | null;
  readonly closeModalOpen?: boolean;
  readonly lastCloseOp?: CloseOperationResponse | null;
  readonly onRetryRuns: () => void;
  readonly onLoadMore: () => void;
  readonly onRetryDetail: () => void;
  readonly onVerifyStatus?: () => void;
  readonly onOpenLogs: (runId: string) => void;
  readonly onRequestClose: (
    sessionId: string,
    action: ConsoleCloseAction,
    triggerEl?: HTMLElement | null,
  ) => void;
  readonly onSetSessionNote?: ConsoleClientPort["setSessionNote"];
  readonly onSessionNoteHistory?: ConsoleClientPort["sessionNoteHistory"];
  readonly onSyncSessionNote?: (
    sessionId: string,
    snapshot: SessionNoteSnapshot,
  ) => void;
  readonly embedClient?: ConsoleEmbedClientPort | null;
  readonly theme?: EmbedTheme;
  readonly embedLimits?: Partial<EmbedLimitsConfig>;
}

export function SessionsView({
  runs,
  runsScope,
  onSelectScope,
  loading,
  loadingMore,
  runsError,
  staleNotice,
  busy,
  selectedKey,
  onSelectEntry,
  onCloseSelection,
  selectedSession,
  sessionDetailLoading,
  sessionDetailError,
  closeModalOpen = false,
  lastCloseOp = null,
  onRetryRuns,
  onLoadMore,
  onRetryDetail,
  onVerifyStatus,
  onOpenLogs,
  onRequestClose,
  onSetSessionNote,
  onSessionNoteHistory,
  onSyncSessionNote,
  embedClient = null,
  theme = "system",
  embedLimits,
}: SessionsViewProps) {
  const isNarrow = useIsNarrowViewport(760);
  const [query, setQuery] = useState("");
  const [narrowDetailOpen, setNarrowDetailOpen] = useState(false);
  const [embedExpanded, setEmbedExpanded] = useState(true);
  const [liveSnapshot, setLiveSnapshot] = useState<EmbedSessionSnapshot | null>(
    null,
  );
  const listRef = useRef<HTMLDivElement | null>(null);

  const allItems = useMemo(() => runs?.items ?? [], [runs]);
  const counts = useMemo(
    () => runs?.counts ?? computeLoadedSampleCounts(allItems),
    [runs, allItems],
  );
  const historyLimited = Boolean(runs?.historyLimited || runs?.nextCursor);

  // Filter by scope on client as well (supports unified scope: "all" fetch or scoped fetch)
  const scopeItems = useMemo(() => {
    if (!runs) return [];
    if (runs.scope === "all") {
      return allItems.filter((item) => matchesRunScope(item, runsScope));
    }
    return allItems;
  }, [runs, allItems, runsScope]);

  const filteredItems = useMemo(
    () => scopeItems.filter((item) => matchesSessionQuery(item, query)),
    [scopeItems, query],
  );

  const disambiguators = useMemo(
    () => buildDisambiguatorMap(filteredItems),
    [filteredItems],
  );

  const selectedEntry = useMemo(
    () =>
      (selectedKey
        ? (filteredItems.find((item) => item.key === selectedKey) ??
          allItems.find((item) => item.key === selectedKey))
        : null) ?? null,
    [selectedKey, filteredItems, allItems],
  );

  // Check if sampledAt is older than threshold
  const isSampleOld = useMemo(() => {
    if (!runs?.sampledAt) return false;
    const parsed = Date.parse(runs.sampledAt);
    if (!Number.isFinite(parsed)) return false;
    return Date.now() - parsed > STALE_THRESHOLD_MS;
  }, [runs?.sampledAt]);

  const showStaleBanner = Boolean(runs && (staleNotice || isSampleOld));
  const showNarrowDetail =
    isNarrow && narrowDetailOpen && selectedEntry !== null;

  const matchedDetailSession =
    selectedEntry &&
    selectedSession &&
    selectedEntry.sessionId &&
    selectedSession.session.sessionId === selectedEntry.sessionId
      ? selectedSession.session
      : null;
  const canEmbedSelected = Boolean(
    embedClient &&
    matchedDetailSession &&
    !matchedDetailSession.isSelf &&
    (matchedDetailSession.status === "active" ||
      matchedDetailSession.status === "detached"),
  );
  const hasWideEmbeddedPanel = !isNarrow && canEmbedSelected && embedExpanded;

  const handleRowSelect = (entry: RunEntry) => {
    setEmbedExpanded(true);
    setLiveSnapshot(null);
    onSelectEntry(entry);
    if (isNarrow) {
      setNarrowDetailOpen(true);
    }
  };

  const focusRowByKey = (key: string) => {
    const buttons =
      listRef.current?.querySelectorAll<HTMLButtonElement>(
        "[data-session-key]",
      );
    if (!buttons) return;
    for (const btn of buttons) {
      if (btn.getAttribute("data-session-key") === key) {
        btn.focus();
        return;
      }
    }
  };

  const handleCloseNarrow = () => {
    setNarrowDetailOpen(false);
    // Restore focus to previously selected row after returning to list
    if (selectedKey) {
      requestAnimationFrame(() => {
        focusRowByKey(selectedKey);
      });
    }
  };

  const handleRowKeyDown = (
    event: React.KeyboardEvent<HTMLButtonElement>,
    index: number,
  ) => {
    if (filteredItems.length === 0) return;
    let targetIdx: number | null = null;
    if (event.key === "ArrowDown") {
      targetIdx = Math.min(index + 1, filteredItems.length - 1);
    } else if (event.key === "ArrowUp") {
      targetIdx = Math.max(index - 1, 0);
    } else if (event.key === "Home") {
      targetIdx = 0;
    } else if (event.key === "End") {
      targetIdx = filteredItems.length - 1;
    }
    if (targetIdx === null || targetIdx === index) return;
    event.preventDefault();
    const nextItem = filteredItems[targetIdx];
    if (!nextItem) return;
    setEmbedExpanded(true);
    setLiveSnapshot(null);
    onSelectEntry(nextItem);
    focusRowByKey(nextItem.key);
  };

  const countForScope = (scope: RunScope): number => {
    if (scope === "all") return counts.all;
    if (scope === "active") return counts.active;
    if (scope === "attention") return counts.attention;
    return counts.history;
  };

  return (
    <section
      className="panel sessions-panel"
      aria-label="Runs and Sessions"
      data-testid="sessions-view"
    >
      <header className="sessions-toolbar">
        <div className="sessions-toolbar-controls">
          <div
            className="segmented sessions-scope-tabs"
            role="tablist"
            aria-label="会话视角"
          >
            {SCOPE_TABS.map((tabItem) => (
              <button
                key={tabItem.id}
                type="button"
                role="tab"
                aria-selected={runsScope === tabItem.id}
                className={
                  runsScope === tabItem.id
                    ? "btn btn-primary btn-sm"
                    : "btn btn-ghost btn-sm"
                }
                onClick={() => {
                  onSelectScope(tabItem.id);
                }}
              >
                <span>{tabItem.label}</span>
                <span className="sessions-tab-count">
                  {countForScope(tabItem.id)}
                </span>
              </button>
            ))}
          </div>

          <div className="sessions-toolbar-right">
            <div className="sessions-local-search">
              <Search
                size={14}
                aria-hidden="true"
                className="sessions-search-icon"
              />
              <input
                type="search"
                className="sessions-search-input"
                value={query}
                onChange={(event) => {
                  setQuery(event.target.value);
                }}
                aria-label="仅筛选已载入的本机会话（全部空间）"
                placeholder="筛选已载入会话…"
                data-testid="sessions-local-search"
              />
              {query.length > 0 && (
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="清空本地筛选"
                  title="清空本地筛选"
                  onClick={() => {
                    setQuery("");
                  }}
                >
                  <X size={13} aria-hidden="true" />
                </button>
              )}
            </div>

            <button
              type="button"
              className="btn btn-ghost btn-sm sessions-refresh-btn"
              data-testid="sessions-refresh-btn"
              aria-label="刷新会话列表"
              disabled={busy || loading}
              onClick={onRetryRuns}
            >
              <RefreshCw size={13} aria-hidden="true" />
              <span>刷新</span>
            </button>
          </div>
        </div>
      </header>

      {showStaleBanner && runs && (
        <div
          className="notice-banner sessions-stale-banner"
          role="status"
          data-testid="sessions-stale-banner"
        >
          <span>
            <strong>观测可能已过期：</strong>
            上次采样时间 {formatExactTimestamp(runs.sampledAt)}
            {runsError ? `（最近刷新失败：${runsError}）` : ""}
          </span>
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            disabled={busy}
            onClick={onRetryRuns}
          >
            <RefreshCw size={13} aria-hidden="true" />
            重试
          </button>
        </div>
      )}

      {loading && !runs ? (
        <div className="sessions-state-box" role="status">
          <p className="muted">正在加载本机 Sessions…</p>
        </div>
      ) : runsError && !runs ? (
        <div
          className="alert-banner alert-banner-row sessions-state-box"
          role="alert"
          data-testid="sessions-error-state"
        >
          <span>
            <strong>加载 Sessions 失败：</strong>
            {runsError}
          </span>
          <button
            type="button"
            className="btn btn-primary btn-sm"
            disabled={busy}
            onClick={onRetryRuns}
          >
            重试
          </button>
        </div>
      ) : (
        <div
          className={
            isNarrow
              ? "sessions-body sessions-body-narrow"
              : hasWideEmbeddedPanel
                ? "sessions-body sessions-body-embedded"
                : "sessions-body"
          }
        >
          {!showNarrowDetail && (
            <div
              className="sessions-list-pane"
              ref={listRef}
              tabIndex={-1}
              aria-label="Sessions 工作列表"
            >
              {filteredItems.length === 0 ? (
                query.trim().length > 0 ? (
                  <div
                    className="sessions-state-box"
                    data-testid="sessions-no-match"
                  >
                    <p className="muted">
                      当前已载入样本中无匹配项（“{query.trim()}”）。
                    </p>
                    {historyLimited && (
                      <p className="muted">
                        仅在已载入样本内查找，可加载更多历史后继续查找。
                      </p>
                    )}
                    <div className="row-actions">
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        onClick={() => {
                          setQuery("");
                        }}
                      >
                        清空筛选
                      </button>
                      {runs?.nextCursor && (
                        <button
                          type="button"
                          className="btn btn-primary btn-sm"
                          disabled={loadingMore || busy}
                          onClick={onLoadMore}
                        >
                          {loadingMore ? "加载中…" : "加载更多历史"}
                        </button>
                      )}
                    </div>
                  </div>
                ) : (
                  <div
                    className="sessions-state-box"
                    data-testid="sessions-empty"
                  >
                    <p className="muted">
                      {allItems.length === 0
                        ? "本机暂无 Session 记录。"
                        : "当前视角暂无 Session 记录。"}
                    </p>
                  </div>
                )
              ) : (
                <div className="sessions-list" role="list">
                  {filteredItems.map((item, idx) => {
                    const isSelected = selectedEntry?.key === item.key;
                    const runtime = deriveRuntimeStatus(item);
                    const saveOutput = deriveSaveOutputStatus(item);
                    const primary = sessionPrimaryTitle(item);
                    const secondary = sessionSecondaryContext(item);
                    const disambiguator = disambiguators.get(item.key);
                    const commandPreview = formatLaunchCommand(item).preview;
                    const displayTime = formatRelativeTime(
                      isHistoryEntry(item)
                        ? (item.endedAt ?? item.startedAt)
                        : item.startedAt,
                    );

                    return (
                      <button
                        key={item.key}
                        type="button"
                        role="listitem"
                        data-session-key={item.key}
                        aria-current={isSelected ? "true" : undefined}
                        className={
                          isSelected
                            ? "session-row session-row-selected"
                            : "session-row"
                        }
                        onClick={() => {
                          handleRowSelect(item);
                        }}
                        onKeyDown={(event) => {
                          handleRowKeyDown(event, idx);
                        }}
                      >
                        <div className="session-row-main">
                          <div className="session-row-title-line">
                            <span className="session-row-title">{primary}</span>
                            {disambiguator && (
                              <span className="session-row-disambiguator mono">
                                {disambiguator}
                              </span>
                            )}
                          </div>
                          {secondary && (
                            <div className="session-row-context">
                              {secondary}
                            </div>
                          )}
                          <div className="session-row-args session-launch-args mono">
                            {commandPreview}
                          </div>
                          {typeof item.note === "string" && (
                            <div
                              className="session-row-note"
                              data-testid="session-row-note"
                              title={
                                item.noteUpdatedAt
                                  ? `便签更新于 ${formatExactTimestamp(item.noteUpdatedAt)}（${item.noteUpdatedAt}）`
                                  : item.note
                              }
                            >
                              便签：{item.note.replace(/\s+/g, " ")}
                            </div>
                          )}
                        </div>

                        <div className="session-row-status">
                          <span className={toneBadgeClass(runtime.tone)}>
                            {runtime.label}
                          </span>
                        </div>

                        <div className="session-row-save">
                          <span className={toneBadgeClass(saveOutput.tone)}>
                            {saveOutput.label}
                          </span>
                        </div>

                        <div className="session-row-time">{displayTime}</div>
                      </button>
                    );
                  })}
                </div>
              )}

              {historyLimited && (
                <div
                  className="truncation-bar sessions-history-bar"
                  data-testid="sessions-history-limited"
                >
                  <span>
                    历史覆盖受限：当前仅展示已载入样本（共 {counts.all} 条，含{" "}
                    {counts.history} 条历史）。
                  </span>
                  {runs?.nextCursor && (
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={loadingMore || busy}
                      onClick={onLoadMore}
                    >
                      {loadingMore ? "加载中…" : "加载更多历史"}
                    </button>
                  )}
                </div>
              )}

              <footer
                className="sessions-status-footer muted"
                data-testid="sessions-status-footer"
              >
                本机全部空间 · 计数为已载入样本
                {historyLimited ? "（历史受限）" : ""}
              </footer>
            </div>
          )}

          {(!isNarrow || showNarrowDetail) && (
            <SessionInspector
              entry={selectedEntry}
              detail={selectedSession}
              detailLoading={sessionDetailLoading}
              detailError={sessionDetailError}
              sampledAt={runs?.sampledAt ?? null}
              busy={busy}
              isNarrow={isNarrow}
              closeModalOpen={closeModalOpen}
              lastCloseOp={lastCloseOp}
              onCloseNarrow={handleCloseNarrow}
              {...(onCloseSelection
                ? {
                    onClosePanel: () => {
                      setLiveSnapshot(null);
                      onCloseSelection();
                    },
                  }
                : {})}
              onRetryDetail={onRetryDetail}
              {...(onVerifyStatus ? { onVerifyStatus } : {})}
              onOpenLogs={onOpenLogs}
              onRequestClose={onRequestClose}
              {...(onSetSessionNote ? { onSetSessionNote } : {})}
              {...(onSessionNoteHistory ? { onSessionNoteHistory } : {})}
              {...(onSyncSessionNote ? { onSyncSessionNote } : {})}
              embedClient={embedClient}
              theme={theme}
              {...(embedLimits ? { embedLimits } : {})}
              embedExpanded={embedExpanded}
              onToggleEmbedExpanded={() => {
                setEmbedExpanded((prev) => !prev);
              }}
              onFocusLiveView={() => {
                setEmbedExpanded(true);
              }}
              liveSessionSnapshot={liveSnapshot}
              onLiveSessionSnapshot={setLiveSnapshot}
            />
          )}
        </div>
      )}
    </section>
  );
}
