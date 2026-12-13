import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  AlertTriangle,
  ArrowLeft,
  ChevronRight,
  FolderOpen,
} from "lucide-react";
import {
  entryDisplayName,
  entryKindLabel,
  parentDirPath,
  type ConsoleClientPort,
  type ConsoleFsEntry,
  type ConsoleFsListResponse,
  type ConsoleFsStatResponse,
  type SwarmCatalogEntry,
} from "./model.js";
import type {
  SelectionState,
  SwarmSelectionContextValue,
} from "./swarm-context.js";
import { EntryKindIcon, FileInspector } from "./FileInspector.js";

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function isSwarmFsBlocked(
  selectedSwarm: SwarmCatalogEntry | null,
  selectionState: SelectionState,
): boolean {
  if (selectionState === "loading") return false;
  if (!selectedSwarm) return true;
  return (
    selectedSwarm.availability === "offline" ||
    selectedSwarm.availability === "unauthorized" ||
    selectedSwarm.availability === "error"
  );
}

export interface FileExplorerState {
  readonly currentPath: string;
  readonly entries: readonly ConsoleFsEntry[];
  readonly listResponse: ConsoleFsListResponse | null;
  readonly listLoading: boolean;
  readonly loadingMore: boolean;
  readonly listError: string | null;
  readonly selectedEntry: ConsoleFsEntry | null;
  readonly statResponse: ConsoleFsStatResponse | null;
  readonly statLoading: boolean;
  readonly statError: string | null;
  readonly navigate: (
    path: string,
    options?: { readonly selectPath?: string | null },
  ) => void;
  readonly loadMore: () => void;
  readonly selectEntry: (entry: ConsoleFsEntry | null) => void;
  readonly retryLs: () => void;
  readonly retryStat: () => void;
  readonly locateEntry: (entry: ConsoleFsEntry) => void;
}

export function useFileExplorerState(
  client: ConsoleClientPort | undefined,
  selectedIdentityKey: string | null,
  selectedSwarm: SwarmCatalogEntry | null,
  selectionState: SelectionState,
): FileExplorerState {
  const [currentPath, setCurrentPath] = useState("");
  const [listResponse, setListResponse] =
    useState<ConsoleFsListResponse | null>(null);
  const [entries, setEntries] = useState<readonly ConsoleFsEntry[]>([]);
  const [listLoading, setListLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [fallbackSelectedEntry, setFallbackSelectedEntry] =
    useState<ConsoleFsEntry | null>(null);
  const [statResponse, setStatResponse] =
    useState<ConsoleFsStatResponse | null>(null);
  const [statLoading, setStatLoading] = useState(false);
  const [statError, setStatError] = useState<string | null>(null);

  const mountedRef = useRef(true);
  const swarmEpochRef = useRef(0);
  const selectedKeyRef = useRef<string | null>(selectedIdentityKey);
  const lsSeqRef = useRef(0);
  const statSeqRef = useRef(0);
  const lsAbortRef = useRef<AbortController | null>(null);
  const statAbortRef = useRef<AbortController | null>(null);
  const currentPathRef = useRef("");
  const selectedPathRef = useRef<string | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      lsAbortRef.current?.abort();
      statAbortRef.current?.abort();
    };
  }, []);

  const isStaleRequest = useCallback(
    (
      signal: AbortSignal,
      seq: number,
      latestSeq: number,
      epoch: number,
      identityKey: string,
    ) =>
      !mountedRef.current ||
      signal.aborted ||
      seq !== latestSeq ||
      epoch !== swarmEpochRef.current ||
      identityKey !== selectedKeyRef.current,
    [],
  );

  const fetchStat = useCallback(
    (identityKey: string, path: string, epoch: number) => {
      if (!client) return;
      statAbortRef.current?.abort();
      const controller = new AbortController();
      statAbortRef.current = controller;
      const seq = ++statSeqRef.current;
      setStatLoading(true);
      setStatError(null);
      setStatResponse(null);

      void client
        .fsStat({ identityKey, path }, controller.signal)
        .then((res) => {
          if (
            isStaleRequest(
              controller.signal,
              seq,
              statSeqRef.current,
              epoch,
              identityKey,
            )
          ) {
            return;
          }
          setStatResponse(res);
          setStatError(null);
          setStatLoading(false);
        })
        .catch((cause) => {
          if (
            isStaleRequest(
              controller.signal,
              seq,
              statSeqRef.current,
              epoch,
              identityKey,
            )
          ) {
            return;
          }
          setStatError(errorText(cause));
          setStatLoading(false);
        });
    },
    [client, isStaleRequest],
  );

  const fetchLs = useCallback(
    (
      identityKey: string,
      path: string,
      epoch: number,
      options?: {
        readonly cursor?: string;
        readonly append?: boolean;
        readonly selectPath?: string | null;
        readonly selectFallback?: ConsoleFsEntry | null;
      },
    ) => {
      if (!client) return;
      const isAppend = Boolean(options?.append && options.cursor);
      if (!isAppend) {
        lsAbortRef.current?.abort();
        statAbortRef.current?.abort();
        statSeqRef.current++;
        setStatLoading(false);
        setStatError(null);
        setStatResponse(null);
      }
      const controller = new AbortController();
      lsAbortRef.current = controller;
      const seq = ++lsSeqRef.current;

      if (isAppend) {
        setLoadingMore(true);
      } else {
        setListLoading(true);
        setListError(null);
      }

      void client
        .fsLs(
          {
            identityKey,
            path,
            ...(options?.cursor ? { cursor: options.cursor } : {}),
          },
          controller.signal,
        )
        .then((res) => {
          if (
            isStaleRequest(
              controller.signal,
              seq,
              lsSeqRef.current,
              epoch,
              identityKey,
            )
          ) {
            return;
          }
          setListResponse(res);
          setListError(null);
          setListLoading(false);
          setLoadingMore(false);

          if (isAppend) {
            setEntries((prev) => {
              const seen = new Set(prev.map((item) => item.path));
              const merged = [...prev];
              for (const item of res.entries) {
                if (!seen.has(item.path)) {
                  seen.add(item.path);
                  merged.push(item);
                }
              }
              return merged;
            });
          } else {
            setEntries(res.entries);
            if (options?.selectPath) {
              const found = res.entries.find(
                (item) => item.path === options.selectPath,
              );
              selectedPathRef.current = options.selectPath;
              setSelectedPath(options.selectPath);
              setFallbackSelectedEntry(found ?? options.selectFallback ?? null);
              fetchStat(identityKey, options.selectPath, epoch);
            }
          }
        })
        .catch((cause) => {
          if (
            isStaleRequest(
              controller.signal,
              seq,
              lsSeqRef.current,
              epoch,
              identityKey,
            )
          ) {
            return;
          }
          setListError(errorText(cause));
          setListLoading(false);
          setLoadingMore(false);
        });
    },
    [client, fetchStat, isStaleRequest],
  );

  // Immediately abort & reset on Swarm change (AC-07 / TC-21)
  const blocked = isSwarmFsBlocked(selectedSwarm, selectionState);
  const canLoadCurrentSwarm =
    Boolean(client) &&
    Boolean(selectedIdentityKey) &&
    Boolean(selectedSwarm) &&
    selectionState !== "loading" &&
    !blocked;

  useEffect(() => {
    const keyChanged = selectedKeyRef.current !== selectedIdentityKey;
    selectedKeyRef.current = selectedIdentityKey;

    if (keyChanged) {
      swarmEpochRef.current += 1;
      lsSeqRef.current += 1;
      statSeqRef.current += 1;
      lsAbortRef.current?.abort();
      statAbortRef.current?.abort();
      lsAbortRef.current = null;
      statAbortRef.current = null;
      currentPathRef.current = "";
      selectedPathRef.current = null;
      setCurrentPath("");
      setListResponse(null);
      setEntries([]);
      setListLoading(false);
      setLoadingMore(false);
      setListError(null);
      setSelectedPath(null);
      setFallbackSelectedEntry(null);
      setStatResponse(null);
      setStatLoading(false);
      setStatError(null);
    }

    if (canLoadCurrentSwarm && selectedIdentityKey) {
      // Load root directory on initial valid swarm or after swarm switch
      if (
        keyChanged ||
        (!listResponse &&
          !listLoading &&
          !listError &&
          currentPathRef.current === "")
      ) {
        fetchLs(selectedIdentityKey, "", swarmEpochRef.current);
      }
    }
  }, [selectedIdentityKey, canLoadCurrentSwarm, fetchLs]);

  const navigate = useCallback(
    (path: string, options?: { readonly selectPath?: string | null }) => {
      const targetKey = selectedKeyRef.current;
      if (!client || !targetKey || blocked) return;
      currentPathRef.current = path;
      setCurrentPath(path);
      const nextSelect = options?.selectPath ?? null;
      selectedPathRef.current = nextSelect;
      setSelectedPath(nextSelect);
      if (!nextSelect) {
        setFallbackSelectedEntry(null);
      }
      setEntries([]);
      setListResponse(null);
      fetchLs(targetKey, path, swarmEpochRef.current, {
        ...(nextSelect ? { selectPath: nextSelect } : {}),
      });
    },
    [client, blocked, fetchLs],
  );

  const loadMore = useCallback(() => {
    const targetKey = selectedKeyRef.current;
    const cursor = listResponse?.nextCursor;
    if (!client || !targetKey || !cursor || loadingMore || listLoading) return;
    fetchLs(targetKey, currentPathRef.current, swarmEpochRef.current, {
      cursor,
      append: true,
    });
  }, [client, listResponse, loadingMore, listLoading, fetchLs]);

  const selectEntry = useCallback(
    (entry: ConsoleFsEntry | null) => {
      if (!entry) {
        statAbortRef.current?.abort();
        statSeqRef.current += 1;
        selectedPathRef.current = null;
        setSelectedPath(null);
        setFallbackSelectedEntry(null);
        setStatResponse(null);
        setStatError(null);
        setStatLoading(false);
        return;
      }
      const targetKey = selectedKeyRef.current;
      selectedPathRef.current = entry.path;
      setSelectedPath(entry.path);
      setFallbackSelectedEntry(entry);
      if (client && targetKey && !blocked) {
        fetchStat(targetKey, entry.path, swarmEpochRef.current);
      }
    },
    [client, blocked, fetchStat],
  );

  const retryLs = useCallback(() => {
    const targetKey = selectedKeyRef.current;
    if (!client || !targetKey || blocked) return;
    fetchLs(targetKey, currentPathRef.current, swarmEpochRef.current);
  }, [client, blocked, fetchLs]);

  const retryStat = useCallback(() => {
    const targetKey = selectedKeyRef.current;
    const path = selectedPathRef.current;
    if (!client || !targetKey || !path || blocked) return;
    fetchStat(targetKey, path, swarmEpochRef.current);
  }, [client, blocked, fetchStat]);

  const locateEntry = useCallback(
    (entry: ConsoleFsEntry) => {
      const targetKey = selectedKeyRef.current;
      if (!client || !targetKey || blocked) return;
      const parent = parentDirPath(entry.path);
      currentPathRef.current = parent;
      setCurrentPath(parent);
      selectedPathRef.current = entry.path;
      setSelectedPath(entry.path);
      setFallbackSelectedEntry(entry);
      setEntries([]);
      setListResponse(null);
      fetchLs(targetKey, parent, swarmEpochRef.current, {
        selectPath: entry.path,
        selectFallback: entry,
      });
    },
    [client, blocked, fetchLs],
  );

  const selectedEntry = useMemo(() => {
    if (!selectedPath) return null;
    return (
      entries.find((item) => item.path === selectedPath) ??
      (fallbackSelectedEntry?.path === selectedPath
        ? fallbackSelectedEntry
        : null)
    );
  }, [entries, selectedPath, fallbackSelectedEntry]);

  return {
    currentPath,
    entries,
    listResponse,
    listLoading,
    loadingMore,
    listError,
    selectedEntry,
    statResponse,
    statLoading,
    statError,
    navigate,
    loadMore,
    selectEntry,
    retryLs,
    retryStat,
    locateEntry,
  };
}

function useIsNarrowViewport(breakpointPx = 760): boolean {
  const getMatches = useCallback(() => {
    if (typeof window === "undefined") return false;
    const mq =
      typeof window.matchMedia === "function"
        ? window.matchMedia(`(max-width: ${breakpointPx}px)`)
        : null;
    return Boolean(mq?.matches) || window.innerWidth <= breakpointPx;
  }, [breakpointPx]);

  const [narrow, setNarrow] = useState<boolean>(getMatches);

  useEffect(() => {
    const update = () => {
      setNarrow(getMatches());
    };
    window.addEventListener("resize", update);
    const mq =
      typeof window.matchMedia === "function"
        ? window.matchMedia(`(max-width: ${breakpointPx}px)`)
        : null;
    mq?.addEventListener("change", update);
    return () => {
      window.removeEventListener("resize", update);
      mq?.removeEventListener("change", update);
    };
  }, [breakpointPx, getMatches]);

  return narrow;
}

export interface FileExplorerViewProps {
  readonly swarmCtx: SwarmSelectionContextValue;
  readonly explorer: FileExplorerState;
  readonly onFocusSwarmSwitcher: () => void;
  readonly hasClient: boolean;
}

export function FileExplorerView({
  swarmCtx,
  explorer,
  onFocusSwarmSwitcher,
  hasClient,
}: FileExplorerViewProps) {
  const isNarrow = useIsNarrowViewport(760);
  const selectedSwarm = swarmCtx.selectedSwarm;
  const blocked = isSwarmFsBlocked(selectedSwarm, swarmCtx.selectionState);

  const breadcrumbs = useMemo(() => {
    if (!explorer.currentPath) return [];
    const parts = explorer.currentPath.split("/").filter(Boolean);
    return parts.map((segment, index) => ({
      segment,
      path: parts.slice(0, index + 1).join("/"),
    }));
  }, [explorer.currentPath]);

  const duplicateNames = useMemo(() => {
    const counts = new Map<string, number>();
    for (const entry of explorer.entries) {
      const label = entryDisplayName(entry);
      counts.set(label, (counts.get(label) ?? 0) + 1);
    }
    const dups = new Set<string>();
    for (const [name, count] of counts) {
      if (count > 1) dups.add(name);
    }
    return dups;
  }, [explorer.entries]);

  if (swarmCtx.selectionState === "loading") {
    return (
      <section className="panel" aria-label="Files">
        <p className="muted">正在加载当前 Swarm 状态…</p>
      </section>
    );
  }

  if (blocked || !selectedSwarm) {
    return (
      <section className="panel explorer-blocked" aria-label="Files">
        <header className="panel-head">
          <h2>当前空间不可浏览</h2>
        </header>
        <p className="muted">
          {!selectedSwarm
            ? (swarmCtx.selectionNotice ??
              swarmCtx.catalogError ??
              "当前未选择有效 Swarm，请在右上角「Swarm & Profile」菜单中选择空间。")
            : `空间 "${selectedSwarm.displayName}" 当前状态为 ${selectedSwarm.availability}${
                selectedSwarm.errorMessage
                  ? `（${selectedSwarm.errorMessage}）`
                  : ""
              }，暂无法浏览目录。`}
        </p>
        <div className="row-actions">
          {swarmCtx.selectionState === "catalog-error" ? (
            <button
              type="button"
              className="btn btn-primary"
              disabled={!hasClient || swarmCtx.busy}
              onClick={() => void swarmCtx.reloadCatalog()}
            >
              重试加载目录
            </button>
          ) : (
            <>
              <button
                type="button"
                className="btn btn-primary"
                onClick={onFocusSwarmSwitcher}
              >
                选择空间
              </button>
              {selectedSwarm?.transport === "hub" && (
                <button
                  type="button"
                  className="btn"
                  disabled={!hasClient || swarmCtx.busy}
                  onClick={() => void swarmCtx.retrySelectedSwarm()}
                >
                  {swarmCtx.busy ? "探测中…" : "重试探测"}
                </button>
              )}
            </>
          )}
        </div>
      </section>
    );
  }

  const canGoUp = explorer.currentPath.length > 0;
  const goUp = () => {
    if (!canGoUp) return;
    const parent =
      explorer.listResponse?.parentPath ?? parentDirPath(explorer.currentPath);
    explorer.navigate(parent);
  };

  const handleRowKeyDown = (
    event: KeyboardEvent<HTMLTableRowElement>,
    entry: ConsoleFsEntry,
    index: number,
  ) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      const next = explorer.entries[index + 1];
      if (next) explorer.selectEntry(next);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      const prev = explorer.entries[index - 1];
      if (prev) explorer.selectEntry(prev);
    } else if (event.key === "Enter" || event.key === "ArrowRight") {
      if (
        (entry.kind === "bundle" || entry.kind === "dir") &&
        entry.available
      ) {
        event.preventDefault();
        explorer.navigate(entry.path);
      }
    } else if (event.key === "Backspace" || event.key === "ArrowLeft") {
      if (canGoUp) {
        event.preventDefault();
        goUp();
      }
    }
  };

  const showInspectorOverlay = isNarrow && explorer.selectedEntry !== null;

  return (
    <section className="explorer-root" aria-label="Files">
      <div className="explorer-pathbar">
        <button
          type="button"
          className="btn btn-ghost btn-sm"
          disabled={!canGoUp}
          onClick={goUp}
          data-testid="explorer-up-btn"
        >
          <ArrowLeft size={14} aria-hidden="true" className="btn-icon" />
          <span>返回上级</span>
        </button>

        <nav className="explorer-breadcrumbs" aria-label="目录路径">
          <button
            type="button"
            className={
              breadcrumbs.length === 0
                ? "breadcrumb-seg breadcrumb-seg-current"
                : "breadcrumb-seg"
            }
            onClick={() => {
              explorer.navigate("");
            }}
          >
            {selectedSwarm.displayName}
          </button>
          {breadcrumbs.map((crumb, idx) => {
            const isLast = idx === breadcrumbs.length - 1;
            return (
              <span key={crumb.path} className="breadcrumb-group">
                <ChevronRight
                  size={13}
                  aria-hidden="true"
                  className="breadcrumb-sep"
                />
                <button
                  type="button"
                  className={
                    isLast
                      ? "breadcrumb-seg breadcrumb-seg-current"
                      : "breadcrumb-seg"
                  }
                  onClick={() => {
                    explorer.navigate(crumb.path);
                  }}
                >
                  {crumb.segment}
                </button>
              </span>
            );
          })}
        </nav>

        <div className="explorer-pathbar-meta">
          {explorer.listResponse?.isInsideBundle && (
            <span className="badge badge-ok">Bundle 内部</span>
          )}
          {explorer.listLoading && (
            <span className="badge badge-muted">加载中…</span>
          )}
        </div>
      </div>

      <div
        className={
          isNarrow ? "explorer-body explorer-body-narrow" : "explorer-body"
        }
      >
        {!showInspectorOverlay && (
          <div className="explorer-list-pane panel">
            {explorer.listError ? (
              <div className="alert-banner alert-banner-row" role="alert">
                <span>
                  <strong>目录读取失败：</strong>
                  {explorer.listError}
                </span>
                <button
                  type="button"
                  className="btn btn-primary btn-sm"
                  onClick={explorer.retryLs}
                >
                  重试
                </button>
              </div>
            ) : !explorer.listLoading &&
              explorer.entries.length === 0 &&
              !explorer.listResponse?.truncated ? (
              <div className="explorer-empty" data-testid="explorer-empty">
                <p>此目录没有内容</p>
                {canGoUp && (
                  <button
                    type="button"
                    className="btn btn-ghost btn-sm"
                    onClick={goUp}
                  >
                    返回上级
                  </button>
                )}
              </div>
            ) : (
              <>
                <div className="table-wrap">
                  <table className="data-table explorer-table">
                    <thead>
                      <tr>
                        <th>名称 / 类型</th>
                        <th>简介</th>
                        <th>操作</th>
                      </tr>
                    </thead>
                    <tbody>
                      {explorer.entries.map((entry, index) => {
                        const displayName = entryDisplayName(entry);
                        const isSelected =
                          explorer.selectedEntry?.path === entry.path;
                        const showPathHint =
                          duplicateNames.has(displayName) ||
                          (entry.kind === "bundle" &&
                            entry.title &&
                            entry.title !== entry.name);
                        return (
                          <tr
                            key={entry.path}
                            tabIndex={0}
                            aria-selected={isSelected}
                            className={
                              isSelected
                                ? "explorer-row row-selected"
                                : "explorer-row"
                            }
                            data-entry-path={entry.path}
                            data-entry-kind={entry.kind}
                            onClick={() => {
                              explorer.selectEntry(entry);
                            }}
                            onDoubleClick={() => {
                              if (
                                (entry.kind === "bundle" ||
                                  entry.kind === "dir") &&
                                entry.available
                              ) {
                                explorer.navigate(entry.path);
                              }
                            }}
                            onKeyDown={(event) => {
                              handleRowKeyDown(event, entry, index);
                            }}
                          >
                            <td>
                              <div className="explorer-name-cell">
                                <EntryKindIcon kind={entry.kind} />
                                <span className="explorer-name-text">
                                  {displayName}
                                </span>
                                <span className="badge badge-muted">
                                  {entryKindLabel(entry.kind)}
                                </span>
                                {!entry.available && (
                                  <span className="badge badge-warn">
                                    <AlertTriangle
                                      size={11}
                                      aria-hidden="true"
                                      className="badge-icon"
                                    />
                                    记录存在 · 内容暂不可用
                                  </span>
                                )}
                              </div>
                              {showPathHint && (
                                <div className="explorer-subpath mono muted">
                                  {entry.path}
                                </div>
                              )}
                            </td>
                            <td className="explorer-desc-cell">
                              {entry.description ? (
                                <span className="explorer-desc-text">
                                  {entry.description}
                                </span>
                              ) : !entry.available &&
                                entry.unavailableReason ? (
                                <span className="muted explorer-desc-text">
                                  {entry.unavailableReason}
                                </span>
                              ) : (
                                <span className="muted">—</span>
                              )}
                            </td>
                            <td className="explorer-action-cell">
                              {entry.kind === "bundle" && entry.available && (
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm"
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    explorer.navigate(entry.path);
                                  }}
                                >
                                  <FolderOpen
                                    size={13}
                                    aria-hidden="true"
                                    className="btn-icon"
                                  />
                                  <span>进入内部</span>
                                </button>
                              )}
                              {entry.kind === "dir" && entry.available && (
                                <button
                                  type="button"
                                  className="btn btn-ghost btn-sm"
                                  onClick={(event) => {
                                    event.stopPropagation();
                                    explorer.navigate(entry.path);
                                  }}
                                >
                                  <span>进入</span>
                                </button>
                              )}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>

                {(explorer.listResponse?.truncated ||
                  explorer.listResponse?.nextCursor) && (
                  <div
                    className="truncation-bar"
                    role="status"
                    data-testid="explorer-truncation"
                  >
                    <span>
                      结果已截断：当前展示前 {explorer.entries.length} 项
                      {explorer.listResponse.total !== null
                        ? `（共 ${explorer.listResponse.total} 项）`
                        : ""}
                      ，未显示全部内容。
                      {!explorer.listResponse.nextCursor &&
                        "请缩小范围或逐层浏览。"}
                    </span>
                    {explorer.listResponse.nextCursor && (
                      <button
                        type="button"
                        className="btn btn-sm"
                        disabled={explorer.loadingMore}
                        onClick={explorer.loadMore}
                      >
                        {explorer.loadingMore ? "加载中…" : "加载更多"}
                      </button>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}

        <FileInspector
          swarmName={selectedSwarm.displayName}
          entry={explorer.selectedEntry}
          statResponse={explorer.statResponse}
          statLoading={explorer.statLoading}
          statError={explorer.statError}
          onRetryStat={explorer.retryStat}
          onEnterBundle={(path) => {
            explorer.navigate(path);
          }}
          isNarrow={isNarrow}
          onCloseNarrow={() => {
            explorer.selectEntry(null);
          }}
        />
      </div>
    </section>
  );
}
