import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import {
  ChevronLeft,
  ChevronRight,
  LayoutGrid,
  List,
  RefreshCw,
} from "lucide-react";
import type {
  EmbedLimitsConfig,
  EmbedSessionTargetRequest,
  EmbedTheme,
} from "@ipab/mcp-apps-sdk/view";
import {
  entryDisplayName,
  parentDirPath,
  type ConsoleClientPort,
  type ConsoleEmbedClientPort,
  type ConsoleFsEntry,
  type ConsoleFsListResponse,
  type ConsoleFsStatResponse,
  type SwarmCatalogEntry,
} from "./model.js";
import type {
  SelectionState,
  SwarmSelectionContextValue,
} from "./swarm-context.js";
import { ArtifactCard } from "./ArtifactCard.js";
import { EmbeddedSessionFrame } from "./EmbeddedSessionFrame.js";
import { EntryKindIcon, FileInspector } from "./FileInspector.js";

export function buildBundleEmbedRequest(
  entry: ConsoleFsEntry,
  swarm: SwarmCatalogEntry,
): EmbedSessionTargetRequest {
  const swarmSelector =
    swarm.transport === "local"
      ? "local"
      : (swarm.alias ?? swarm.url ?? swarm.swarmId ?? swarm.displayName);
  const cleanPath = entry.path.replace(/^\/+/, "");
  const target =
    swarm.transport === "local"
      ? `ipab://local/${cleanPath}`
      : swarm.alias
        ? `ipab://${swarm.alias}/${cleanPath}`
        : (entry.contentLink ??
          (entry.cid ? `ipfs://${entry.cid}` : `/${cleanPath}`));
  return {
    kind: "target",
    target,
    swarm: swarmSelector,
  };
}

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

export type FileExplorerViewMode = "list" | "cards";

export interface FileExplorerViewProps {
  readonly swarmCtx: SwarmSelectionContextValue;
  readonly explorer: FileExplorerState;
  readonly onFocusSwarmSwitcher: () => void;
  readonly hasClient: boolean;
  readonly embedClient?: ConsoleEmbedClientPort | null;
  readonly theme?: EmbedTheme;
  readonly onOpenEmbeddedBundle?: (entry: ConsoleFsEntry) => void;
  readonly embedLimits?: Partial<EmbedLimitsConfig>;
}

export function FileExplorerView({
  swarmCtx,
  explorer,
  onFocusSwarmSwitcher,
  hasClient,
  embedClient = null,
  theme = "system",
  onOpenEmbeddedBundle,
  embedLimits,
}: FileExplorerViewProps) {
  const isNarrow = useIsNarrowViewport(760);
  const [viewMode, setViewMode] = useState<FileExplorerViewMode>("list");
  const selectedSwarm = swarmCtx.selectedSwarm;
  const blocked = isSwarmFsBlocked(selectedSwarm, swarmCtx.selectionState);

  const [embeddedBundle, setEmbeddedBundle] = useState<ConsoleFsEntry | null>(
    null,
  );
  const [embedDirty, setEmbedDirty] = useState(false);
  const [pendingAction, setPendingAction] = useState<(() => void) | null>(null);
  const listPaneRef = useRef<HTMLDivElement | null>(null);

  const focusEntryByPath = useCallback((path: string) => {
    const items = listPaneRef.current?.querySelectorAll<HTMLElement>(
      '[role="option"][data-entry-path]',
    );
    if (!items) return;
    for (const item of items) {
      if (item.getAttribute("data-entry-path") === path) {
        item.focus();
        return;
      }
    }
  }, []);

  useEffect(() => {
    setEmbeddedBundle(null);
    setEmbedDirty(false);
    setPendingAction(null);
  }, [swarmCtx.selectedIdentityKey, explorer.currentPath]);

  const openEmbeddedBundle = useCallback(
    (entry: ConsoleFsEntry) => {
      if (entry.kind !== "bundle" || !entry.available) {
        return;
      }
      onOpenEmbeddedBundle?.(entry);
      if (!embedClient) {
        return;
      }
      if (embeddedBundle && embeddedBundle.path === entry.path) {
        if (explorer.selectedEntry?.path !== entry.path) {
          explorer.selectEntry(entry);
        }
        return;
      }
      if (embeddedBundle && embedDirty) {
        setPendingAction(() => () => {
          if (explorer.selectedEntry?.path !== entry.path) {
            explorer.selectEntry(entry);
          }
          setEmbeddedBundle(entry);
        });
        return;
      }
      if (explorer.selectedEntry?.path !== entry.path) {
        explorer.selectEntry(entry);
      }
      setEmbeddedBundle(entry);
    },
    [embedClient, embeddedBundle, embedDirty, explorer, onOpenEmbeddedBundle],
  );

  const selectRowEntry = useCallback(
    (entry: ConsoleFsEntry): boolean => {
      if (embeddedBundle && embeddedBundle.path !== entry.path) {
        if (embedDirty) {
          setPendingAction(() => () => {
            setEmbeddedBundle(null);
            explorer.selectEntry(entry);
            focusEntryByPath(entry.path);
          });
          return false;
        }
        setEmbeddedBundle(null);
      }
      explorer.selectEntry(entry);
      return true;
    },
    [embeddedBundle, embedDirty, explorer, focusEntryByPath],
  );

  const handleCloseEmbedded = useCallback(() => {
    setEmbedDirty(false);
    if (pendingAction) {
      const next = pendingAction;
      setPendingAction(null);
      next();
    } else {
      setEmbeddedBundle(null);
    }
  }, [pendingAction]);

  const handleCloseNarrow = useCallback(() => {
    if (embeddedBundle && embedDirty) {
      setPendingAction(() => () => {
        setEmbeddedBundle(null);
        explorer.selectEntry(null);
      });
      return;
    }
    setEmbeddedBundle(null);
    explorer.selectEntry(null);
  }, [embeddedBundle, embedDirty, explorer]);

  const embeddedRequest = useMemo(() => {
    if (!embeddedBundle || !selectedSwarm) return null;
    return buildBundleEmbedRequest(embeddedBundle, selectedSwarm);
  }, [embeddedBundle, selectedSwarm]);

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

  const activeTabStopPath = useMemo(() => {
    const selectedPath = explorer.selectedEntry?.path ?? null;
    if (
      selectedPath &&
      explorer.entries.some((entry) => entry.path === selectedPath)
    ) {
      return selectedPath;
    }
    return explorer.entries[0]?.path ?? null;
  }, [explorer.entries, explorer.selectedEntry]);

  if (swarmCtx.selectionState === "loading") {
    return (
      <section className="explorer-state" aria-label="Files">
        <p className="muted">正在加载当前 Swarm 状态…</p>
      </section>
    );
  }

  if (blocked || !selectedSwarm) {
    return (
      <section className="explorer-state explorer-blocked" aria-label="Files">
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
              className="icon-btn icon-btn-primary"
              aria-label="重试加载目录"
              title="重试加载目录"
              disabled={!hasClient || swarmCtx.busy}
              onClick={() => void swarmCtx.reloadCatalog()}
            >
              <RefreshCw size={14} aria-hidden="true" />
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
                  className="icon-btn"
                  aria-label={swarmCtx.busy ? "探测中…" : "重试探测"}
                  title={swarmCtx.busy ? "探测中…" : "重试探测"}
                  disabled={!hasClient || swarmCtx.busy}
                  onClick={() => void swarmCtx.retrySelectedSwarm()}
                >
                  <RefreshCw size={14} aria-hidden="true" />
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

  const moveSelectionToIndex = (targetIndex: number) => {
    const target = explorer.entries[targetIndex];
    if (!target) return;
    if (selectRowEntry(target)) {
      focusEntryByPath(target.path);
    }
  };

  const handleRowKeyDown = (
    event: KeyboardEvent<HTMLDivElement>,
    entry: ConsoleFsEntry,
    index: number,
  ) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      moveSelectionToIndex(index + 1);
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      moveSelectionToIndex(index - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveSelectionToIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveSelectionToIndex(explorer.entries.length - 1);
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

  const handleCardActivate = (entry: ConsoleFsEntry) => {
    if (entry.kind === "dir" && entry.available) {
      explorer.navigate(entry.path);
      return;
    }
    if (
      entry.kind === "bundle" &&
      entry.available &&
      (embedClient || onOpenEmbeddedBundle)
    ) {
      openEmbeddedBundle(entry);
      return;
    }
    selectRowEntry(entry);
  };

  const handleCardKeyDown = (
    event: KeyboardEvent<HTMLDivElement>,
    entry: ConsoleFsEntry,
    index: number,
  ) => {
    if (event.key === "ArrowDown" || event.key === "ArrowRight") {
      event.preventDefault();
      moveSelectionToIndex(index + 1);
    } else if (event.key === "ArrowUp" || event.key === "ArrowLeft") {
      event.preventDefault();
      moveSelectionToIndex(index - 1);
    } else if (event.key === "Home") {
      event.preventDefault();
      moveSelectionToIndex(0);
    } else if (event.key === "End") {
      event.preventDefault();
      moveSelectionToIndex(explorer.entries.length - 1);
    } else if (event.key === "Backspace") {
      if (canGoUp) {
        event.preventDefault();
        goUp();
      }
    } else if (event.key === "Enter") {
      event.preventDefault();
      handleCardActivate(entry);
    }
  };

  const showInspectorOverlay = isNarrow && explorer.selectedEntry !== null;

  return (
    <section className="explorer-root" aria-label="Files">
      <div className="explorer-pathbar">
        <button
          type="button"
          className="icon-btn"
          aria-label="返回上级"
          title="返回上级"
          disabled={!canGoUp}
          onClick={goUp}
          data-testid="explorer-up-btn"
        >
          <ChevronLeft size={16} aria-hidden="true" />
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
          <div
            className="view-mode-toggle"
            role="group"
            aria-label="视图切换"
            data-testid="explorer-view-mode-toggle"
          >
            <button
              type="button"
              className={
                viewMode === "list"
                  ? "view-mode-btn view-mode-btn-active"
                  : "view-mode-btn"
              }
              aria-pressed={viewMode === "list"}
              data-view-mode="list"
              onClick={() => {
                setViewMode("list");
              }}
            >
              <List size={14} aria-hidden="true" />
              <span>列表</span>
            </button>
            <button
              type="button"
              className={
                viewMode === "cards"
                  ? "view-mode-btn view-mode-btn-active"
                  : "view-mode-btn"
              }
              aria-pressed={viewMode === "cards"}
              data-view-mode="cards"
              onClick={() => {
                setViewMode("cards");
              }}
            >
              <LayoutGrid size={14} aria-hidden="true" />
              <span>卡片</span>
            </button>
          </div>
        </div>
      </div>

      <div
        className={
          isNarrow
            ? "explorer-body explorer-body-narrow"
            : embeddedBundle
              ? "explorer-body explorer-body-embedded"
              : "explorer-body"
        }
      >
        {!showInspectorOverlay && (
          <div className="explorer-list-pane" ref={listPaneRef}>
            {explorer.listError ? (
              <div className="alert-banner alert-banner-row" role="alert">
                <span>
                  <strong>目录读取失败：</strong>
                  {explorer.listError}
                </span>
                <button
                  type="button"
                  className="icon-btn icon-btn-primary"
                  aria-label="重试"
                  title="重试"
                  onClick={explorer.retryLs}
                >
                  <RefreshCw size={14} aria-hidden="true" />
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
                    className="icon-btn"
                    aria-label="返回上级"
                    title="返回上级"
                    onClick={goUp}
                  >
                    <ChevronLeft size={16} aria-hidden="true" />
                  </button>
                )}
              </div>
            ) : (
              <>
                {viewMode === "cards" ? (
                  <div
                    className="artifact-card-grid"
                    role="listbox"
                    aria-label="卡片视图"
                    data-testid="artifact-card-grid"
                  >
                    {explorer.entries.map((entry, index) => (
                      <ArtifactCard
                        key={entry.path}
                        entry={entry}
                        selected={explorer.selectedEntry?.path === entry.path}
                        tabIndex={entry.path === activeTabStopPath ? 0 : -1}
                        showPathHint={duplicateNames.has(
                          entryDisplayName(entry),
                        )}
                        onSelect={selectRowEntry}
                        onActivate={handleCardActivate}
                        onKeyDown={(event) => {
                          handleCardKeyDown(event, entry, index);
                        }}
                      />
                    ))}
                  </div>
                ) : (
                  <div
                    className="finder-list"
                    role="listbox"
                    aria-label="文件列表"
                    data-testid="finder-list"
                  >
                    {explorer.entries.map((entry, index) => {
                      const displayName = entryDisplayName(entry);
                      const isSelected =
                        explorer.selectedEntry?.path === entry.path;
                      const canEnter =
                        (entry.kind === "bundle" || entry.kind === "dir") &&
                        entry.available;
                      const showPathHint = duplicateNames.has(displayName);
                      return (
                        <div
                          key={entry.path}
                          role="option"
                          tabIndex={entry.path === activeTabStopPath ? 0 : -1}
                          aria-selected={isSelected}
                          className={
                            isSelected
                              ? "finder-row finder-row-selected"
                              : "finder-row"
                          }
                          data-entry-path={entry.path}
                          data-entry-kind={entry.kind}
                          onClick={() => {
                            selectRowEntry(entry);
                          }}
                          onDoubleClick={() => {
                            if (
                              entry.kind === "bundle" &&
                              entry.available &&
                              embedClient
                            ) {
                              openEmbeddedBundle(entry);
                            } else if (canEnter) {
                              explorer.navigate(entry.path);
                            }
                          }}
                          onKeyDown={(event) => {
                            handleRowKeyDown(event, entry, index);
                          }}
                        >
                          <EntryKindIcon
                            kind={entry.kind}
                            available={entry.available}
                            size={16}
                          />
                          <span className="finder-row-name" title={entry.path}>
                            {displayName}
                          </span>
                          {showPathHint && (
                            <span className="finder-row-dup mono">
                              {entry.path}
                            </span>
                          )}
                          {!entry.available && (
                            <span className="finder-row-unavailable">
                              不可用
                            </span>
                          )}
                          {canEnter && (
                            <button
                              type="button"
                              className="finder-row-enter"
                              data-testid="finder-row-enter"
                              aria-label={`进入 ${displayName}`}
                              title={`进入 ${displayName}`}
                              onClick={(event) => {
                                event.stopPropagation();
                                explorer.navigate(entry.path);
                              }}
                            >
                              <ChevronRight size={15} aria-hidden="true" />
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}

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
            setPendingAction(null);
            setEmbedDirty(false);
            setEmbeddedBundle(null);
            explorer.navigate(path);
          }}
          {...(embedClient || onOpenEmbeddedBundle
            ? { onOpenEmbeddedBundle: openEmbeddedBundle }
            : {})}
          isEmbeddedOpen={Boolean(
            embeddedBundle &&
            explorer.selectedEntry?.path === embeddedBundle.path,
          )}
          embeddedPanel={
            embeddedBundle && embeddedRequest && embedClient ? (
              <EmbeddedSessionFrame
                request={embeddedRequest}
                client={embedClient}
                title={entryDisplayName(embeddedBundle)}
                controlParams={{
                  theme,
                  sizing: { mode: "fixed", height: 480 },
                }}
                {...(embedLimits ? { limits: embedLimits } : {})}
                confirmCloseRequested={pendingAction !== null}
                onCancelCloseConfirm={() => {
                  setPendingAction(null);
                }}
                onDirtyChange={setEmbedDirty}
                onCloseRequest={handleCloseEmbedded}
                onBrowseInnerFiles={() => {
                  const bundlePath = embeddedBundle.path;
                  setPendingAction(null);
                  setEmbedDirty(false);
                  setEmbeddedBundle(null);
                  explorer.navigate(bundlePath);
                }}
                testId="bundle-embedded-frame"
              />
            ) : null
          }
          isNarrow={isNarrow}
          onCloseNarrow={handleCloseNarrow}
        />
      </div>
    </section>
  );
}
