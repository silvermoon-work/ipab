import {
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
  type KeyboardEvent,
} from "react";
import { Dialog } from "radix-ui";
import { AlertTriangle, LocateFixed, RefreshCw, Search, X } from "lucide-react";
import {
  entryDisplayName,
  entryKindLabel,
  formatCidContentLink,
  type ConsoleClientPort,
  type ConsoleFsEntry,
  type ConsoleFsSearchResponse,
} from "./model.js";
import { CopyContentLinkAction } from "./CopyContentLinkAction.js";
import { EntryKindIcon } from "./FileInspector.js";

function errorText(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

const SEARCH_DEBOUNCE_MS = 180;

export interface SpotlightSearchModalProps {
  readonly open: boolean;
  readonly onOpenChange: (open: boolean) => void;
  readonly client: ConsoleClientPort | undefined;
  readonly identityKey: string | null;
  readonly swarmName: string;
  readonly onLocate: (entry: ConsoleFsEntry) => void;
}

export function SpotlightSearchModal({
  open,
  onOpenChange,
  client,
  identityKey,
  swarmName,
  onLocate,
}: SpotlightSearchModalProps) {
  const listboxId = useId();
  const [query, setQuery] = useState("");
  const [response, setResponse] = useState<ConsoleFsSearchResponse | null>(
    null,
  );
  const [matches, setMatches] = useState<readonly ConsoleFsEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadingMore, setLoadingMore] = useState(false);
  const [searchError, setSearchError] = useState<string | null>(null);
  const [activeIndex, setActiveIndex] = useState(0);

  const inputRef = useRef<HTMLInputElement | null>(null);
  const mountedRef = useRef(true);
  const swarmEpochRef = useRef(0);
  const identityKeyRef = useRef<string | null>(identityKey);
  const seqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const debounceRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const cancelInFlight = useCallback(() => {
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    abortRef.current?.abort();
    abortRef.current = null;
    seqRef.current += 1;
  }, []);

  const resetAll = useCallback(() => {
    cancelInFlight();
    setQuery("");
    setResponse(null);
    setMatches([]);
    setLoading(false);
    setLoadingMore(false);
    setSearchError(null);
    setActiveIndex(0);
  }, [cancelInFlight]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      cancelInFlight();
    };
  }, [cancelInFlight]);

  // Immediately abort & clear on Swarm change (AC-07 / TC-21)
  useEffect(() => {
    if (identityKeyRef.current !== identityKey) {
      identityKeyRef.current = identityKey;
      swarmEpochRef.current += 1;
      resetAll();
      if (open) {
        onOpenChange(false);
      }
    }
  }, [identityKey, open, onOpenChange, resetAll]);

  // Cancel in-flight request when closed
  useEffect(() => {
    if (!open) {
      cancelInFlight();
      setLoading(false);
      setLoadingMore(false);
    } else {
      queueMicrotask(() => {
        inputRef.current?.focus();
      });
    }
  }, [open, cancelInFlight]);

  const isStaleSearch = useCallback(
    (signal: AbortSignal, seq: number, epoch: number, targetKey: string) =>
      !mountedRef.current ||
      signal.aborted ||
      seq !== seqRef.current ||
      epoch !== swarmEpochRef.current ||
      targetKey !== identityKeyRef.current,
    [],
  );

  const executeSearch = useCallback(
    (
      q: string,
      options?: { readonly offset?: number; readonly append?: boolean },
    ) => {
      const targetKey = identityKeyRef.current;
      if (!client || !targetKey) return;
      const trimmed = q.trim();
      if (!trimmed) {
        cancelInFlight();
        setResponse(null);
        setMatches([]);
        setLoading(false);
        setLoadingMore(false);
        setSearchError(null);
        setActiveIndex(0);
        return;
      }

      const isAppend = Boolean(options?.append && options.offset !== undefined);
      if (!isAppend) {
        abortRef.current?.abort();
      }
      const controller = new AbortController();
      abortRef.current = controller;
      const seq = ++seqRef.current;
      const epoch = swarmEpochRef.current;

      if (isAppend) {
        setLoadingMore(true);
      } else {
        setLoading(true);
        setSearchError(null);
      }

      void client
        .fsSearch(
          {
            identityKey: targetKey,
            q: trimmed,
            limit: 30,
            offset: options?.offset ?? 0,
          },
          controller.signal,
        )
        .then((res) => {
          if (isStaleSearch(controller.signal, seq, epoch, targetKey)) {
            return;
          }
          setResponse(res);
          setSearchError(null);
          setLoading(false);
          setLoadingMore(false);
          if (isAppend) {
            setMatches((prev) => {
              const seen = new Set(prev.map((m) => m.path));
              const merged = [...prev];
              for (const item of res.matches) {
                if (!seen.has(item.path)) {
                  seen.add(item.path);
                  merged.push(item);
                }
              }
              return merged;
            });
          } else {
            setMatches(res.matches);
            setActiveIndex(0);
          }
        })
        .catch((cause) => {
          if (isStaleSearch(controller.signal, seq, epoch, targetKey)) {
            return;
          }
          setSearchError(errorText(cause));
          setLoading(false);
          setLoadingMore(false);
        });
    },
    [client, cancelInFlight, isStaleSearch],
  );

  const handleQueryChange = (next: string) => {
    setQuery(next);
    if (debounceRef.current) {
      clearTimeout(debounceRef.current);
      debounceRef.current = null;
    }
    const trimmed = next.trim();
    if (!trimmed) {
      cancelInFlight();
      setResponse(null);
      setMatches([]);
      setLoading(false);
      setLoadingMore(false);
      setSearchError(null);
      setActiveIndex(0);
      return;
    }
    // Cancel previous in-flight immediately so stale results cannot land during debounce
    abortRef.current?.abort();
    seqRef.current += 1;
    debounceRef.current = setTimeout(() => {
      debounceRef.current = null;
      executeSearch(trimmed);
    }, SEARCH_DEBOUNCE_MS);
  };

  const activeEntry = matches[activeIndex] ?? null;
  const activeOptionId =
    activeEntry !== null ? `${listboxId}-opt-${activeIndex}` : undefined;

  const handleInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      if (matches.length > 0) {
        event.preventDefault();
        setActiveIndex((prev) => (prev + 1) % matches.length);
      }
    } else if (event.key === "ArrowUp") {
      if (matches.length > 0) {
        event.preventDefault();
        setActiveIndex((prev) => (prev - 1 + matches.length) % matches.length);
      }
    } else if (event.key === "Enter") {
      if (activeEntry) {
        event.preventDefault();
        onOpenChange(false);
        onLocate(activeEntry);
      }
    }
  };

  const trimmedQuery = query.trim();

  return (
    <Dialog.Root open={open} onOpenChange={onOpenChange}>
      <Dialog.Portal>
        <Dialog.Overlay
          className="spotlight-overlay"
          data-testid="spotlight-overlay"
        />
        <Dialog.Content
          className="spotlight-dialog"
          data-testid="spotlight-modal"
          aria-label="Spotlight 全 Swarm 搜索"
        >
          <div className="spotlight-header">
            <div className="spotlight-scope-row">
              <Dialog.Title className="spotlight-title">
                正在搜索整个当前 Swarm：{swarmName}
              </Dialog.Title>
              <button
                type="button"
                className="icon-btn"
                aria-label="关闭搜索"
                title="关闭搜索"
                onClick={() => {
                  onOpenChange(false);
                }}
              >
                <X size={15} aria-hidden="true" />
              </button>
            </div>
            <Dialog.Description className="spotlight-scope-desc">
              默认搜索整个当前所选 Swarm（匹配名称、路径与已有元数据，覆盖
              Bundle、普通文件路径与目录，不含正文全文）。
            </Dialog.Description>
            <div className="spotlight-input-wrap">
              <Search
                size={15}
                aria-hidden="true"
                className="spotlight-input-icon"
              />
              <input
                ref={inputRef}
                type="text"
                role="combobox"
                aria-expanded={matches.length > 0}
                aria-controls={listboxId}
                aria-activedescendant={activeOptionId}
                aria-autocomplete="list"
                className="spotlight-input"
                placeholder={`在 ${swarmName} 中搜索 Bundle 名称、路径或简介…`}
                value={query}
                onChange={(event) => {
                  handleQueryChange(event.target.value);
                }}
                onKeyDown={handleInputKeyDown}
              />
              {query.length > 0 && (
                <button
                  type="button"
                  className="icon-btn icon-btn-sm"
                  aria-label="清空搜索词"
                  title="清空搜索词"
                  onClick={() => {
                    handleQueryChange("");
                    inputRef.current?.focus();
                  }}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              )}
            </div>
          </div>

          <div className="spotlight-body">
            {!trimmedQuery ? (
              <div className="spotlight-placeholder muted">
                输入关键词以在整个 {swarmName} 中查找 Bundle、目录或文件路径（按
                ↑/↓ 选择、Enter 定位、Esc 关闭）。
              </div>
            ) : searchError ? (
              <div className="alert-banner alert-banner-row" role="alert">
                <span>
                  <strong>搜索失败：</strong>
                  {searchError}
                </span>
                <button
                  type="button"
                  className="icon-btn icon-btn-primary"
                  aria-label="重试"
                  title="重试"
                  onClick={() => {
                    executeSearch(trimmedQuery);
                  }}
                >
                  <RefreshCw size={14} aria-hidden="true" />
                </button>
              </div>
            ) : loading && matches.length === 0 ? (
              <div className="spotlight-placeholder muted" role="status">
                正在搜索 {swarmName}…
              </div>
            ) : response && matches.length === 0 ? (
              <div className="spotlight-empty" data-testid="spotlight-empty">
                <p>
                  <strong>没有匹配结果</strong>
                </p>
                <p className="muted">
                  仅匹配名称、路径与已有元数据，不含正文全文。
                </p>
                <button
                  type="button"
                  className="icon-btn"
                  aria-label="清空关键词"
                  title="清空关键词"
                  onClick={() => {
                    handleQueryChange("");
                    inputRef.current?.focus();
                  }}
                >
                  <X size={14} aria-hidden="true" />
                </button>
              </div>
            ) : (
              <div className="spotlight-split">
                <div
                  id={listboxId}
                  role="listbox"
                  aria-label="搜索结果"
                  className="spotlight-list"
                >
                  {matches.map((entry, idx) => {
                    const isActive = idx === activeIndex;
                    const displayName = entryDisplayName(entry);
                    return (
                      <div
                        key={entry.path}
                        id={`${listboxId}-opt-${idx}`}
                        role="option"
                        aria-selected={isActive}
                        className={
                          isActive
                            ? "spotlight-item spotlight-item-active"
                            : "spotlight-item"
                        }
                        onMouseEnter={() => {
                          setActiveIndex(idx);
                        }}
                        onClick={() => {
                          setActiveIndex(idx);
                        }}
                      >
                        <div className="spotlight-item-head">
                          <EntryKindIcon kind={entry.kind} size={14} />
                          <span className="spotlight-item-name">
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
                        <div className="spotlight-item-path mono muted">
                          {entry.path}
                        </div>
                        {entry.description && (
                          <div className="spotlight-item-desc muted">
                            {entry.description}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>

                {activeEntry && (
                  <div
                    className="spotlight-preview"
                    data-testid="spotlight-preview"
                    aria-label="搜索结果预览"
                  >
                    <header className="inspector-head">
                      <div className="inspector-title-row">
                        <EntryKindIcon kind={activeEntry.kind} size={16} />
                        <h3 className="inspector-title">
                          {entryDisplayName(activeEntry)}
                        </h3>
                      </div>
                      <div className="badge-row">
                        <span className="badge badge-muted">
                          {entryKindLabel(activeEntry.kind)}
                        </span>
                        {!activeEntry.available && (
                          <span className="badge badge-warn">
                            记录存在 · 内容暂不可用
                          </span>
                        )}
                      </div>
                    </header>

                    {!activeEntry.available && (
                      <div className="notice-banner" role="status">
                        <span>
                          已找到名称记录，但当前无法取得内容：
                          {activeEntry.unavailableReason ??
                            "本地缓存缺少该内容块"}
                        </span>
                      </div>
                    )}

                    <dl className="inspector-meta">
                      <div>
                        <dt>所属 Swarm</dt>
                        <dd className="inspector-value">{swarmName}</dd>
                      </div>
                      <div>
                        <dt>完整路径</dt>
                        <dd className="mono inspector-value">
                          {activeEntry.path}
                        </dd>
                      </div>
                      <div>
                        <dt>简介</dt>
                        <dd className="inspector-value">
                          {activeEntry.description ?? (
                            <span className="muted">暂无简介</span>
                          )}
                        </dd>
                      </div>
                      <div>
                        <dt>完整 CID</dt>
                        <dd className="mono inspector-value">
                          {activeEntry.cid ?? "无可用 CID"}
                        </dd>
                      </div>
                      <div>
                        <dt>内容链接</dt>
                        <dd className="mono inspector-value">
                          {activeEntry.contentLink ??
                            formatCidContentLink(activeEntry.cid) ??
                            "—"}
                        </dd>
                      </div>
                    </dl>

                    <div className="inspector-actions">
                      <CopyContentLinkAction
                        cid={activeEntry.cid}
                        contentLink={activeEntry.contentLink}
                        unavailable={!activeEntry.available}
                        compact
                      />
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label="定位到所在目录"
                        title="定位到所在目录"
                        onClick={() => {
                          onOpenChange(false);
                          onLocate(activeEntry);
                        }}
                      >
                        <LocateFixed size={15} aria-hidden="true" />
                      </button>
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>

          {response?.hasMore && (
            <div
              className="truncation-bar spotlight-footer"
              role="status"
              data-testid="spotlight-truncation"
            >
              <span>
                结果已截断：当前展示前 {matches.length} 项（共 {response.total}{" "}
                项），未显示全部结果。
              </span>
              {response.nextOffset !== null && (
                <button
                  type="button"
                  className="btn btn-sm"
                  disabled={loadingMore}
                  onClick={() => {
                    executeSearch(trimmedQuery, {
                      offset: response.nextOffset!,
                      append: true,
                    });
                  }}
                >
                  {loadingMore ? "加载中…" : "加载更多"}
                </button>
              )}
            </div>
          )}
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
