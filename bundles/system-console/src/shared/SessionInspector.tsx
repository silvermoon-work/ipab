import { useEffect, useRef, useState } from "react";
import {
  AlertTriangle,
  ChevronLeft,
  RefreshCw,
  Terminal,
  X,
} from "lucide-react";
import type {
  EmbedLimitsConfig,
  EmbedSessionSnapshot,
  EmbedTheme,
} from "@ipab/mcp-apps-sdk/view";
import {
  formatCidContentLink,
  shortCid,
  type CloseOperationResponse,
  type ConsoleClientPort,
  type ConsoleCloseAction,
  type ConsoleEmbedClientPort,
  type RunEntry,
  type SessionDetailResponse,
  type SessionNoteEvent,
  type SessionNoteSnapshot,
} from "./model.js";
import { CopyContentLinkAction } from "./CopyContentLinkAction.js";
import {
  EmbeddedSessionFrame,
  type EmbeddedSessionOpenMetadata,
} from "./EmbeddedSessionFrame.js";
import {
  closeActionDefaultLabel,
  closeOperationStatusLabel,
  deriveRuntimeStatus,
  deriveSaveOutputStatus,
  describeCleanupFact,
  describeNegotiationFact,
  describeProcessExitFact,
  extractNoteVersionConflict,
  formatExactTimestamp,
  formatLaunchCommand,
  formatSessionDuration,
  isDangerousCloseAction,
  isForceOrCleanupAction,
  retentionStateLabel,
  sessionNoteEventActionLabel,
  sessionPrimaryTitle,
  sessionSourceLabel,
  toneBadgeClass,
  type NoteVersionConflictInfo,
} from "./sessions-model.js";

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

export interface SessionInspectorProps {
  readonly entry: RunEntry | null;
  readonly detail: SessionDetailResponse | null;
  readonly detailLoading: boolean;
  readonly detailError: string | null;
  readonly sampledAt?: string | null;
  readonly busy: boolean;
  readonly isNarrow: boolean;
  readonly closeModalOpen?: boolean;
  readonly lastCloseOp?: CloseOperationResponse | null;
  readonly onCloseNarrow?: () => void;
  readonly onClosePanel?: () => void;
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
  readonly embedExpanded?: boolean;
  readonly onToggleEmbedExpanded?: () => void;
  readonly onFocusLiveView?: () => void;
  readonly liveSessionSnapshot?: EmbedSessionSnapshot | null;
  readonly onLiveSessionSnapshot?: (snapshot: EmbedSessionSnapshot) => void;
}

export function SessionInspector({
  entry,
  detail,
  detailLoading,
  detailError,
  sampledAt,
  busy,
  isNarrow,
  closeModalOpen = false,
  lastCloseOp = null,
  onCloseNarrow,
  onClosePanel,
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
  embedExpanded = true,
  onToggleEmbedExpanded,
  onFocusLiveView,
  liveSessionSnapshot = null,
  onLiveSessionSnapshot,
}: SessionInspectorProps) {
  const liveViewSectionRef = useRef<HTMLDivElement | null>(null);
  const currentTargetId = entry ? (entry.sessionId ?? entry.runId) : null;
  const [noteEditing, setNoteEditing] = useState(false);
  const [noteDraft, setNoteDraft] = useState("");
  const [noteSaving, setNoteSaving] = useState(false);
  const [noteError, setNoteError] = useState<string | null>(null);
  const [noteConflict, setNoteConflict] =
    useState<NoteVersionConflictInfo | null>(null);
  const [localNoteOverride, setLocalNoteOverride] = useState<{
    readonly targetId: string;
    readonly snapshot: SessionNoteSnapshot;
  } | null>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [historyEvents, setHistoryEvents] = useState<
    readonly SessionNoteEvent[]
  >([]);
  const [historyNextCursorSeq, setHistoryNextCursorSeq] = useState<
    number | null
  >(null);
  const [historyLoading, setHistoryLoading] = useState(false);
  const [historyLoadingMore, setHistoryLoadingMore] = useState(false);
  const [historyError, setHistoryError] = useState<string | null>(null);
  const noteSaveSeqRef = useRef(0);
  const historyReqSeqRef = useRef(0);

  useEffect(() => {
    noteSaveSeqRef.current += 1;
    historyReqSeqRef.current += 1;
    setNoteEditing(false);
    setNoteDraft("");
    setNoteSaving(false);
    setNoteError(null);
    setNoteConflict(null);
    setHistoryOpen(false);
    setHistoryEvents([]);
    setHistoryNextCursorSeq(null);
    setHistoryLoading(false);
    setHistoryLoadingMore(false);
    setHistoryError(null);
  }, [currentTargetId]);

  useEffect(() => {
    if (!isNarrow || !entry || !onCloseNarrow || closeModalOpen) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        onCloseNarrow();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [isNarrow, entry, onCloseNarrow, closeModalOpen]);

  if (!entry) {
    if (isNarrow) return null;
    return (
      <aside
        className="inspector-panel sessions-inspector-panel inspector-empty"
        aria-label="Session 详情"
        data-testid="session-inspector-empty"
      >
        <p className="muted">
          在左侧列表中选择任意
          Session，查看运行状态、保存成果、脱敏启动参数与技术详情。
        </p>
      </aside>
    );
  }

  const targetId = entry.sessionId ?? entry.runId;
  const matchedDetail =
    detail &&
    targetId &&
    (detail.session.sessionId === targetId ||
      (entry.runId !== null && detail.session.runId === entry.runId))
      ? detail
      : null;

  const session = matchedDetail?.session ?? null;
  const activeLiveSnapshot =
    liveSessionSnapshot &&
    session &&
    liveSessionSnapshot.sessionId === session.sessionId
      ? liveSessionSnapshot
      : null;
  const effectiveEntry: RunEntry = activeLiveSnapshot
    ? {
        ...entry,
        sessionStatus: activeLiveSnapshot.status,
        dirty: activeLiveSnapshot.dirty,
        confirmedCid: activeLiveSnapshot.confirmedCid,
      }
    : entry;

  const baseOpenMeta = session ? deriveOpenMetadataFromDetail(session) : null;
  const effectiveOpenMeta: EmbeddedSessionOpenMetadata | null =
    activeLiveSnapshot
      ? activeLiveSnapshot.mode === "open"
        ? {
            supportsOpenSave: true,
            dirty: activeLiveSnapshot.dirty,
            confirmedCid: activeLiveSnapshot.confirmedCid,
          }
        : null
      : baseOpenMeta;
  const canEmbedSession = Boolean(
    embedClient &&
    session &&
    !session.isSelf &&
    (session.status === "active" || session.status === "detached"),
  );

  const runtime = deriveRuntimeStatus(effectiveEntry);
  const saveOutput = deriveSaveOutputStatus(effectiveEntry);
  const primaryTitle = sessionPrimaryTitle(effectiveEntry);
  const sourceLabel = sessionSourceLabel(effectiveEntry);
  const launchCmd = formatLaunchCommand(effectiveEntry);
  const duration = formatSessionDuration(
    effectiveEntry.startedAt,
    effectiveEntry.endedAt,
  );

  const effectiveReason =
    effectiveEntry.sessionReason ?? matchedDetail?.session.reason;
  const effectiveError =
    effectiveEntry.error ?? matchedDetail?.session.error ?? null;
  const effectivePendingDraft =
    effectiveEntry.pendingDraft ?? matchedDetail?.session.pendingDraft ?? null;
  const effectivePublished =
    effectiveEntry.published ?? matchedDetail?.session.published ?? null;
  const effectiveConfirmedCid =
    activeLiveSnapshot?.confirmedCid ??
    effectiveEntry.confirmedCid ??
    matchedDetail?.session.confirmedCid ??
    null;
  const effectiveOutputPath =
    effectiveEntry.outputPath ?? matchedDetail?.session.outputPath ?? null;
  const effectiveLegacySessionId =
    effectiveEntry.legacySessionId ??
    matchedDetail?.session.legacySessionId ??
    null;

  const entryNoteVersion =
    typeof entry.noteVersion === "number" ? entry.noteVersion : 0;
  const detailNoteVersion =
    matchedDetail && typeof matchedDetail.session.noteVersion === "number"
      ? matchedDetail.session.noteVersion
      : -1;
  const incomingNoteSnapshot: SessionNoteSnapshot =
    matchedDetail && detailNoteVersion >= entryNoteVersion
      ? {
          note:
            typeof matchedDetail.session.note === "string"
              ? matchedDetail.session.note
              : null,
          noteUpdatedAt:
            typeof matchedDetail.session.noteUpdatedAt === "string"
              ? matchedDetail.session.noteUpdatedAt
              : null,
          noteVersion: detailNoteVersion,
        }
      : {
          note: typeof entry.note === "string" ? entry.note : null,
          noteUpdatedAt:
            typeof entry.noteUpdatedAt === "string"
              ? entry.noteUpdatedAt
              : null,
          noteVersion: entryNoteVersion,
        };
  const effectiveNoteSnapshot: SessionNoteSnapshot =
    localNoteOverride &&
    targetId !== null &&
    localNoteOverride.targetId === targetId &&
    localNoteOverride.snapshot.noteVersion > incomingNoteSnapshot.noteVersion
      ? localNoteOverride.snapshot
      : incomingNoteSnapshot;

  const applyNoteSnapshot = (snapshot: SessionNoteSnapshot) => {
    if (!targetId) return;
    setLocalNoteOverride({ targetId, snapshot });
    onSyncSessionNote?.(targetId, snapshot);
  };

  const loadNoteHistory = async (sessionId: string, beforeSeq?: number) => {
    if (!onSessionNoteHistory) return;
    const seq = ++historyReqSeqRef.current;
    if (beforeSeq !== undefined) {
      setHistoryLoadingMore(true);
    } else {
      setHistoryLoading(true);
    }
    setHistoryError(null);
    try {
      const res = await onSessionNoteHistory({
        sessionId,
        order: "desc",
        limit: 50,
        ...(beforeSeq !== undefined ? { beforeSeq } : {}),
      });
      if (seq !== historyReqSeqRef.current) return;
      if (beforeSeq !== undefined) {
        setHistoryEvents((prev) => {
          const seen = new Set(prev.map((ev) => ev.seq));
          const merged = [...prev];
          for (const ev of res.events) {
            if (!seen.has(ev.seq)) {
              seen.add(ev.seq);
              merged.push(ev);
            }
          }
          return merged;
        });
      } else {
        setHistoryEvents([...res.events]);
      }
      setHistoryNextCursorSeq(res.nextCursorSeq);
    } catch (cause) {
      if (seq !== historyReqSeqRef.current) return;
      setHistoryError(cause instanceof Error ? cause.message : String(cause));
    } finally {
      if (seq === historyReqSeqRef.current) {
        setHistoryLoading(false);
        setHistoryLoadingMore(false);
      }
    }
  };

  const submitNote = async (
    nextNote: string | null,
    expectedNoteVersion: number,
    options?: { readonly fromClear?: boolean },
  ) => {
    if (!targetId || !onSetSessionNote || noteSaving) return;
    const seq = ++noteSaveSeqRef.current;
    setNoteSaving(true);
    setNoteError(null);
    try {
      const result = await onSetSessionNote({
        sessionId: targetId,
        note: nextNote,
        expectedNoteVersion,
      });
      if (seq !== noteSaveSeqRef.current) return;
      const snapshot: SessionNoteSnapshot = {
        note: result.note,
        noteUpdatedAt: result.noteUpdatedAt,
        noteVersion: result.noteVersion,
      };
      applyNoteSnapshot(snapshot);
      setNoteConflict(null);
      setNoteEditing(false);
      setNoteDraft(result.note ?? "");
      if (historyOpen && onSessionNoteHistory) {
        void loadNoteHistory(targetId);
      }
    } catch (cause) {
      if (seq !== noteSaveSeqRef.current) return;
      const conflictInfo = extractNoteVersionConflict(cause);
      if (conflictInfo) {
        if (options?.fromClear) {
          setNoteDraft("");
          setNoteEditing(true);
        }
        setNoteConflict(conflictInfo);
        setNoteError(null);
      } else {
        setNoteConflict(null);
        setNoteError(cause instanceof Error ? cause.message : String(cause));
      }
    } finally {
      if (seq === noteSaveSeqRef.current) {
        setNoteSaving(false);
      }
    }
  };

  const handleStartEditNote = () => {
    setNoteDraft(effectiveNoteSnapshot.note ?? "");
    setNoteConflict(null);
    setNoteError(null);
    setNoteEditing(true);
  };

  const handleCancelEditNote = () => {
    setNoteEditing(false);
    setNoteDraft(effectiveNoteSnapshot.note ?? "");
    setNoteConflict(null);
    setNoteError(null);
  };

  const handleLoadLatestConflict = () => {
    if (!noteConflict) return;
    const snapshot: SessionNoteSnapshot = {
      note: noteConflict.currentNote,
      noteUpdatedAt: noteConflict.currentNoteUpdatedAt,
      noteVersion: noteConflict.currentNoteVersion,
    };
    applyNoteSnapshot(snapshot);
    setNoteDraft(noteConflict.currentNote ?? "");
    setNoteConflict(null);
    setNoteError(null);
  };

  const handleOverwriteSave = () => {
    if (!noteConflict) return;
    void submitNote(
      noteDraft.length === 0 ? null : noteDraft,
      noteConflict.currentNoteVersion,
    );
  };

  const handleToggleHistory = () => {
    if (!targetId) return;
    if (historyOpen) {
      setHistoryOpen(false);
      return;
    }
    setHistoryOpen(true);
    void loadNoteHistory(targetId);
  };

  const hasSeparateCandidate =
    Boolean(effectiveEntry.candidateOutputCid) &&
    effectiveEntry.candidateOutputCid !== effectiveEntry.outputCid;

  const allowedActions =
    matchedDetail && !matchedDetail.session.isSelf
      ? matchedDetail.session.allowedCloseActions
      : [];
  const hasCloseAction = allowedActions.some((opt) => opt.action === "close");
  const cleanupNormalActions = allowedActions.filter(
    (opt) => opt.action === "cleanup",
  );
  const forceAndCleanupActions = allowedActions.filter((opt) =>
    isForceOrCleanupAction(opt.action),
  );

  const handleReturnToApp = () => {
    if (onFocusLiveView) {
      onFocusLiveView();
    } else if (!embedExpanded && onToggleEmbedExpanded) {
      onToggleEmbedExpanded();
    }
    if (typeof liveViewSectionRef.current?.scrollIntoView === "function") {
      liveViewSectionRef.current.scrollIntoView({
        behavior: "smooth",
        block: "nearest",
      });
    }
  };

  const recentOps: readonly CloseOperationResponse[] =
    matchedDetail && Array.isArray(matchedDetail.recentOperations)
      ? matchedDetail.recentOperations
      : [];
  const matchedLastOp: CloseOperationResponse | null =
    lastCloseOp &&
    targetId &&
    (lastCloseOp.sessionId === targetId ||
      (entry.runId !== null && lastCloseOp.runId === entry.runId))
      ? lastCloseOp
      : (recentOps[0] ?? null);

  return (
    <aside
      className={
        isNarrow
          ? canEmbedSession && embedExpanded
            ? "inspector-panel sessions-inspector-panel inspector-panel-narrow inspector-panel-embedded"
            : "inspector-panel sessions-inspector-panel inspector-panel-narrow"
          : canEmbedSession && embedExpanded
            ? "inspector-panel sessions-inspector-panel inspector-panel-embedded"
            : "inspector-panel sessions-inspector-panel"
      }
      aria-label="Session 详情"
      data-testid="session-inspector"
    >
      {isNarrow && onCloseNarrow && (
        <div className="inspector-narrow-bar">
          <button
            type="button"
            className="btn btn-ghost btn-sm"
            onClick={onCloseNarrow}
          >
            <ChevronLeft size={15} aria-hidden="true" />
            返回列表
          </button>
        </div>
      )}

      <header className="session-inspector-head">
        <div className="session-inspector-head-row">
          <h3 className="session-inspector-title">{primaryTitle}</h3>
          <div className="row-actions">
            {canEmbedSession && onToggleEmbedExpanded && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                onClick={onToggleEmbedExpanded}
              >
                {embedExpanded ? "收起实时视图" : "展开实时视图"}
              </button>
            )}
            {!isNarrow && onClosePanel && (
              <button
                type="button"
                className="icon-btn"
                aria-label="Close panel"
                title="Close panel"
                onClick={onClosePanel}
              >
                <X size={14} aria-hidden="true" />
              </button>
            )}
          </div>
        </div>
        <div className="badge-row">
          <span className={toneBadgeClass(runtime.tone)}>{runtime.label}</span>
          <span className={toneBadgeClass(saveOutput.tone)}>
            {saveOutput.label}
          </span>
          {Boolean(embedClient) &&
            effectiveOpenMeta?.supportsOpenSave &&
            effectiveOpenMeta.dirty && (
              <span
                className="badge badge-warn"
                data-testid="drawer-dirty-badge"
              >
                Unsaved
              </span>
            )}
          {Boolean(embedClient) &&
            effectiveOpenMeta?.supportsOpenSave &&
            effectiveOpenMeta.confirmedCid && (
              <span
                className="badge badge-muted mono"
                data-testid="drawer-confirmed-cid"
                title={effectiveOpenMeta.confirmedCid}
              >
                {shortCid(effectiveOpenMeta.confirmedCid)}
              </span>
            )}
        </div>
      </header>

      {session?.isSelf && embedClient && (
        <p
          className="muted session-self-note"
          data-testid="session-self-embed-note"
        >
          当前正在查看 System Console 自身会话，不支持自嵌套实时视图。
        </p>
      )}

      {canEmbedSession && embedClient && embedExpanded && session && (
        <div className="session-embed-section" ref={liveViewSectionRef}>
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
            {...(embedLimits ? { limits: embedLimits } : {})}
            initialOpenMetadata={baseOpenMeta}
            {...(onLiveSessionSnapshot
              ? { onSnapshot: onLiveSessionSnapshot }
              : {})}
            {...(session.runId
              ? {
                  onViewLogs: () => {
                    onOpenLogs(session.runId!);
                  },
                }
              : {})}
            testId="session-detail-embed"
          />
        </div>
      )}

      {/* 1. 这是什么工作 */}
      <section className="session-detail-section" aria-label="这是什么工作">
        <div className="inspector-section-label">这是什么工作</div>
        <dl className="inspector-info-list">
          <div className="inspector-info-row">
            <dt>应用</dt>
            <dd className="inspector-value">{primaryTitle}</dd>
          </div>
          {entry.contentTitle && (
            <div className="inspector-info-row">
              <dt>关联内容</dt>
              <dd className="inspector-value">{entry.contentTitle}</dd>
            </div>
          )}
          <div className="inspector-info-row">
            <dt>来源空间 / 路径</dt>
            <dd className="inspector-value">
              {sourceLabel ?? (entry.inputCid ? "来源未知" : "直接运行应用")}
            </dd>
          </div>
        </dl>

        <details className="session-args-disclosure">
          <summary className="session-disclosure-summary">
            启动命令（已脱敏）
          </summary>
          <div className="session-disclosure-body">
            <div className="session-args-full mono">{launchCmd.full}</div>
            {!launchCmd.argsRecorded ? (
              <p className="muted">启动参数未记录，仅展示已知入口</p>
            ) : entry.launchArgs && entry.launchArgs.length === 0 ? (
              <p className="muted">无附加启动参数</p>
            ) : null}
          </div>
        </details>
      </section>

      {/* 1.5 便签（人工 / Agent 注释，严格独立于运行时系统事实） */}
      <section
        className="session-detail-section session-note-section"
        aria-label="便签"
        data-testid="session-note-section"
      >
        <div className="session-note-head">
          <div className="inspector-section-label">便签</div>
          <span
            className="session-note-subtitle muted"
            data-testid="session-note-subtitle"
          >
            人工 / Agent 注释 · 非系统运行状态
          </span>
        </div>

        {noteConflict && (
          <div
            className="alert-banner session-note-conflict"
            role="alert"
            data-testid="session-note-conflict-banner"
          >
            <div className="session-note-conflict-title">
              便签版本冲突（服务端已更新至 v
              {String(noteConflict.currentNoteVersion)}），你的草稿已保留。
            </div>
            <div className="session-note-conflict-latest">
              最新便签：{noteConflict.currentNote ?? "（已清空）"}
            </div>
            {noteConflict.currentNoteUpdatedAt && (
              <div className="session-note-conflict-time muted">
                远端更新时间：
                {formatExactTimestamp(noteConflict.currentNoteUpdatedAt)}
              </div>
            )}
            <div className="row-actions session-note-conflict-actions">
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={noteSaving}
                data-testid="session-note-load-latest-btn"
                onClick={handleLoadLatestConflict}
              >
                加载最新
              </button>
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={noteSaving}
                data-testid="session-note-overwrite-btn"
                onClick={handleOverwriteSave}
              >
                覆盖保存
              </button>
            </div>
          </div>
        )}

        {noteError && !noteConflict && (
          <div
            className="alert-banner session-note-error"
            role="alert"
            data-testid="session-note-error"
          >
            {noteError}
          </div>
        )}

        {noteEditing ? (
          <div className="session-note-editor">
            <textarea
              className="session-note-textarea"
              aria-label="编辑便签"
              data-testid="session-note-textarea"
              rows={3}
              value={noteDraft}
              disabled={noteSaving}
              placeholder="输入人工或 Agent 注释…"
              onChange={(event) => {
                setNoteDraft(event.target.value);
              }}
            />
            <div className="row-actions session-note-actions">
              <button
                type="button"
                className="btn btn-primary btn-sm"
                disabled={noteSaving || !onSetSessionNote}
                data-testid="session-note-save-btn"
                onClick={() => {
                  void submitNote(
                    noteDraft.length === 0 ? null : noteDraft,
                    effectiveNoteSnapshot.noteVersion,
                  );
                }}
              >
                保存
              </button>
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={noteSaving}
                data-testid="session-note-cancel-btn"
                onClick={handleCancelEditNote}
              >
                取消
              </button>
            </div>
          </div>
        ) : (
          <div className="session-note-display">
            {effectiveNoteSnapshot.note !== null ? (
              <div
                className="session-note-text"
                data-testid="session-note-content"
              >
                {effectiveNoteSnapshot.note}
              </div>
            ) : (
              <p
                className="muted session-note-empty"
                data-testid="session-note-empty"
              >
                暂无便签
              </p>
            )}
            {effectiveNoteSnapshot.noteUpdatedAt && (
              <div
                className="session-note-meta muted"
                data-testid="session-note-updated-at"
              >
                便签更新于{" "}
                {formatExactTimestamp(effectiveNoteSnapshot.noteUpdatedAt)}
              </div>
            )}
          </div>
        )}

        <div className="row-actions session-note-actions">
          {!noteEditing && targetId && onSetSessionNote && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={noteSaving}
              data-testid="session-note-edit-btn"
              onClick={handleStartEditNote}
            >
              编辑
            </button>
          )}
          {!noteEditing &&
            targetId &&
            onSetSessionNote &&
            effectiveNoteSnapshot.note !== null && (
              <button
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={noteSaving}
                data-testid="session-note-clear-btn"
                onClick={() => {
                  void submitNote(null, effectiveNoteSnapshot.noteVersion, {
                    fromClear: true,
                  });
                }}
              >
                清空
              </button>
            )}
          {targetId && onSessionNoteHistory && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              aria-expanded={historyOpen}
              data-testid="session-note-history-toggle"
              onClick={handleToggleHistory}
            >
              变更历史
            </button>
          )}
        </div>

        {historyOpen && (
          <div
            className="session-note-history"
            data-testid="session-note-history"
          >
            {historyLoading ? (
              <p className="muted" role="status">
                正在加载变更历史…
              </p>
            ) : historyError ? (
              <div className="alert-banner" role="alert">
                {historyError}
              </div>
            ) : historyEvents.length === 0 ? (
              <p className="muted">暂无便签变更记录。</p>
            ) : (
              <>
                <ul className="plain-list session-note-history-list">
                  {historyEvents.map((ev) => (
                    <li
                      key={ev.seq}
                      className="session-note-history-item"
                      data-testid={`session-note-history-item-${String(ev.seq)}`}
                    >
                      <div className="session-note-history-item-head">
                        <span className="mono">#{String(ev.seq)}</span>
                        <span className="badge badge-muted">
                          {sessionNoteEventActionLabel(ev)}
                        </span>
                        <span className="muted">
                          {formatExactTimestamp(ev.createdAt)}
                        </span>
                      </div>
                      <div className="session-note-history-diff">
                        <div>
                          <span className="muted">修改前：</span>
                          <span>{ev.previousNote ?? "（无）"}</span>
                        </div>
                        <div>
                          <span className="muted">修改后：</span>
                          <span>{ev.nextNote ?? "（已清空）"}</span>
                        </div>
                      </div>
                    </li>
                  ))}
                </ul>
                {historyNextCursorSeq !== null && targetId && (
                  <div className="row-actions">
                    <button
                      type="button"
                      className="btn btn-ghost btn-sm"
                      disabled={historyLoadingMore}
                      data-testid="session-note-history-load-more"
                      onClick={() => {
                        void loadNoteHistory(targetId, historyNextCursorSeq);
                      }}
                    >
                      {historyLoadingMore ? "加载中…" : "加载更多"}
                    </button>
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </section>

      {/* 2. 现在怎样 */}
      <section className="session-detail-section" aria-label="现在怎样">
        <div className="inspector-section-label">现在怎样</div>
        <div className="session-status-callout">
          <p className="session-status-line">
            <strong>运行状态：</strong>
            {runtime.label} — {runtime.sublabel}
          </p>
          <p className="session-status-line">
            <strong>保存与成果：</strong>
            {saveOutput.label} — {saveOutput.sublabel}
          </p>
        </div>

        {(effectiveReason || effectiveError) && (
          <div className="alert-banner session-reason-box" role="status">
            {effectiveReason && (
              <div className="mono">
                原因：{effectiveReason.code}（观测源：{effectiveReason.source}
                {effectiveReason.exitCode !== undefined &&
                effectiveReason.exitCode !== null
                  ? ` · exit=${String(effectiveReason.exitCode)}`
                  : ""}
                {effectiveReason.signal
                  ? ` · signal=${effectiveReason.signal}`
                  : ""}
                ）
              </div>
            )}
            {effectiveError && <div>错误详情：{effectiveError}</div>}
          </div>
        )}

        <dl className="inspector-info-list">
          <div className="inspector-info-row">
            <dt>观测来源</dt>
            <dd className="mono inspector-value">{entry.metadataSource}</dd>
          </div>
          <div className="inspector-info-row">
            <dt>观测时间</dt>
            <dd className="inspector-value">
              {formatExactTimestamp(entry.metadataObservedAt ?? sampledAt)}
            </dd>
          </div>
        </dl>
      </section>

      {/* 3. 留下了什么 */}
      <section className="session-detail-section" aria-label="留下了什么">
        <div className="inspector-section-label">留下了什么</div>

        {entry.outputCid ? (
          <div className="session-artifact-card">
            <div className="session-artifact-head">
              <div>
                <div className="session-artifact-title">
                  {entry.outputTitle ?? "未提供成果名称"}
                </div>
                <div className="session-artifact-meta mono">
                  {formatCidContentLink(entry.outputCid)}
                </div>
                {entry.outputSchemaCid && (
                  <div className="session-artifact-meta mono muted">
                    Schema: {shortCid(entry.outputSchemaCid)}
                  </div>
                )}
              </div>
              <CopyContentLinkAction
                cid={entry.outputCid}
                unavailable={entry.outputAvailable === false}
                compact
              />
            </div>
            {entry.outputAvailable === false && (
              <div
                className="notice-banner session-missing-block"
                role="status"
              >
                <AlertTriangle size={14} aria-hidden="true" />
                <span>记录存在，但本机内容块当前不可取</span>
              </div>
            )}
          </div>
        ) : (
          <p className="muted session-no-artifact">
            暂无已确认的最终成果引用。
          </p>
        )}

        {hasSeparateCandidate && entry.candidateOutputCid && (
          <div className="session-artifact-card session-artifact-candidate">
            <div className="session-artifact-head">
              <div>
                <span className="badge badge-warn">
                  候选输出（尚未作为最终成果确认）
                </span>
                <div className="session-artifact-title">
                  {entry.candidateOutputTitle ?? "未提供成果名称"}
                </div>
                <div className="session-artifact-meta mono">
                  {formatCidContentLink(entry.candidateOutputCid)}
                </div>
              </div>
              <CopyContentLinkAction
                cid={entry.candidateOutputCid}
                unavailable={entry.candidateOutputAvailable === false}
                compact
              />
            </div>
            {entry.candidateOutputAvailable === false && (
              <div
                className="notice-banner session-missing-block"
                role="status"
              >
                <AlertTriangle size={14} aria-hidden="true" />
                <span>记录存在，但本机内容块当前不可取</span>
              </div>
            )}
          </div>
        )}

        {effectivePendingDraft && (
          <div className="session-artifact-card session-artifact-draft">
            <span className="badge badge-info">本机恢复草稿</span>
            <p className="session-draft-note">
              仅存在本机恢复草稿，本轮不提供恢复或继续编辑操作。
            </p>
            <div className="session-artifact-meta mono">
              draft: {shortCid(effectivePendingDraft.draftCid)} · base:{" "}
              {shortCid(effectivePendingDraft.baseCid)}
            </div>
            <div className="session-artifact-meta muted">
              更新时间：{formatExactTimestamp(effectivePendingDraft.updatedAt)}
            </div>
          </div>
        )}

        {effectivePublished && (
          <div className="session-artifact-card session-artifact-published">
            <span className="badge badge-ok">已独立发布</span>
            <div className="session-artifact-meta mono">
              目标：{effectivePublished.target}
            </div>
            <div className="session-artifact-meta mono muted">
              {formatCidContentLink(effectivePublished.cid)}
            </div>
          </div>
        )}

        {!effectivePublished && (entry.outputCid || effectiveConfirmedCid) && (
          <p className="muted session-boundary-note">
            本机已确认保存或输出，未自动推断源路径已写回或已独立发布。
          </p>
        )}

        <dl className="inspector-info-list">
          <div className="inspector-info-row">
            <dt>本机保留状态</dt>
            <dd className="inspector-value">
              {retentionStateLabel(entry.retentionState)}
            </dd>
          </div>
        </dl>

        <p className="footnote">
          复制 CID 引用仅提供内容地址，不保证其他设备可获取或本机永久保留。
        </p>
      </section>

      {/* 4. 什么时候发生 */}
      <section className="session-detail-section" aria-label="什么时候发生">
        <div className="inspector-section-label">什么时候发生</div>
        <dl className="inspector-info-list">
          <div className="inspector-info-row">
            <dt>开始时间</dt>
            <dd className="inspector-value">
              {formatExactTimestamp(entry.startedAt)}
            </dd>
          </div>
          <div className="inspector-info-row">
            <dt>运行结束时间</dt>
            <dd className="inspector-value">
              {formatExactTimestamp(entry.endedAt)}
            </dd>
          </div>
          {duration && (
            <div className="inspector-info-row">
              <dt>持续时长</dt>
              <dd className="inspector-value">{duration}</dd>
            </div>
          )}
        </dl>
      </section>

      {/* 5. 结束与清理 / 需要排障时 */}
      <section className="session-detail-section" aria-label="结束与清理">
        <div className="inspector-section-label">结束与清理</div>

        <div
          className="row-actions session-troubleshoot-actions"
          data-testid="session-actions-normal"
        >
          {entry.runId && (
            <button
              type="button"
              className="btn btn-ghost btn-sm"
              disabled={busy}
              onClick={() => {
                onOpenLogs(entry.runId!);
              }}
            >
              <Terminal size={13} aria-hidden="true" />
              Logs
            </button>
          )}

          {matchedDetail && !matchedDetail.session.isSelf && hasCloseAction && (
            <button
              type="button"
              className="btn btn-primary btn-sm"
              data-testid="session-close-trigger"
              disabled={busy}
              onClick={(event) => {
                onRequestClose(
                  matchedDetail.session.sessionId,
                  "close",
                  event.currentTarget,
                );
              }}
            >
              关闭
            </button>
          )}

          {matchedDetail &&
            !matchedDetail.session.isSelf &&
            cleanupNormalActions.map((opt) => (
              <button
                key={opt.action}
                type="button"
                className="btn btn-ghost btn-sm"
                disabled={busy}
                onClick={(event) => {
                  onRequestClose(
                    matchedDetail.session.sessionId,
                    opt.action,
                    event.currentTarget,
                  );
                }}
              >
                {opt.label || closeActionDefaultLabel(opt.action)}
              </button>
            ))}
        </div>

        {matchedDetail &&
          !matchedDetail.session.isSelf &&
          forceAndCleanupActions.length > 0 && (
            <>
              <hr className="session-actions-divider" />
              <div
                className="session-actions-group"
                data-testid="session-actions-force-cleanup"
              >
                <div className="session-actions-group-label">强制与清理</div>
                <div className="row-actions session-troubleshoot-actions">
                  {forceAndCleanupActions.map((opt) => (
                    <button
                      key={opt.action}
                      type="button"
                      className={
                        isDangerousCloseAction(opt.action)
                          ? "btn btn-danger btn-sm"
                          : "btn btn-ghost btn-sm"
                      }
                      disabled={busy}
                      onClick={(event) => {
                        onRequestClose(
                          matchedDetail.session.sessionId,
                          opt.action,
                          event.currentTarget,
                        );
                      }}
                    >
                      {opt.action === "kill"
                        ? closeActionDefaultLabel(opt.action)
                        : opt.label || closeActionDefaultLabel(opt.action)}
                    </button>
                  ))}
                </div>
              </div>
            </>
          )}

        {matchedDetail?.session.isSelf && (
          <p
            className="muted session-self-guard"
            data-testid="session-self-guard"
          >
            当前为 System Console 自身会话，已禁用关闭操作以防止自关（不可在当前
            Console 中关闭、强制终止或清理自身）。
          </p>
        )}

        {matchedDetail &&
          !matchedDetail.session.isSelf &&
          allowedActions.length === 0 && (
            <p className="muted">当前状态无可用的受控关闭操作。</p>
          )}

        {matchedLastOp &&
          (() => {
            const opBadge = closeOperationStatusLabel(
              matchedLastOp.status,
              matchedLastOp.negotiation,
            );
            const negotiationFact = describeNegotiationFact(matchedLastOp);
            const processFact = describeProcessExitFact(matchedLastOp);
            const cleanupFact = describeCleanupFact(matchedLastOp);
            const outcome = negotiationFact.outcome;
            const panelRole =
              matchedLastOp.status === "timed_out" ||
              matchedLastOp.status === "failed" ||
              matchedLastOp.status === "uncertain" ||
              outcome === "timed_out" ||
              outcome === "exited_abnormally" ||
              cleanupFact.suggestRemoveOnly
                ? "alert"
                : "status";
            const actionSessionId =
              matchedDetail?.session.sessionId ?? matchedLastOp.sessionId;
            const isNotSelf = !matchedDetail?.session.isSelf;
            const canRetryClose =
              isNotSelf &&
              (matchedDetail
                ? allowedActions.some((opt) => opt.action === "close")
                : outcome === "rejected");
            const canForceKill =
              isNotSelf &&
              (matchedDetail
                ? allowedActions.some((opt) => opt.action === "kill")
                : Boolean(actionSessionId));
            const canReturnToApp = Boolean(canEmbedSession && embedClient);
            const isRecoverableTimeout =
              outcome === "timed_out" &&
              negotiationFact.timeoutPhase === "negotiation_response" &&
              (!matchedDetail ||
                matchedDetail.session.status === "active" ||
                matchedDetail.session.status === "detached");
            const logRunId = matchedLastOp.runId ?? entry.runId;

            const showVerifyBtn =
              Boolean(onVerifyStatus) &&
              (outcome === "timed_out" || matchedLastOp.status === "uncertain");
            const showReturnToAppBtn =
              canReturnToApp &&
              (outcome === "rejected" || isRecoverableTimeout);
            const showRetryCloseBtn =
              canRetryClose &&
              (outcome === "rejected" || outcome === "timed_out");
            const showForceKillBtn =
              canForceKill &&
              (outcome === "rejected" || outcome === "timed_out");
            const showLogsBtn =
              Boolean(logRunId) && outcome === "exited_abnormally";
            const hasFollowUpActions =
              showVerifyBtn ||
              showReturnToAppBtn ||
              showRetryCloseBtn ||
              showForceKillBtn ||
              showLogsBtn;

            return (
              <div
                className="close-result-panel"
                role={panelRole}
                aria-label="最近操作结果"
                data-testid="session-close-result-panel"
              >
                <div className="close-result-head">
                  <strong>最近操作结果</strong>
                  <span className={toneBadgeClass(opBadge.tone)}>
                    {opBadge.label}
                  </span>
                </div>

                <dl className="close-result-facts">
                  <div
                    className="close-result-fact-row"
                    data-testid="close-fact-negotiation"
                  >
                    <dt>协商结果</dt>
                    <dd>
                      <div className="close-result-fact-badges">
                        <span className={toneBadgeClass(negotiationFact.tone)}>
                          {negotiationFact.label}
                        </span>
                        {negotiationFact.appCode && (
                          <span
                            className="badge badge-muted mono"
                            data-testid="close-fact-app-code"
                          >
                            {negotiationFact.appCode}
                          </span>
                        )}
                        {negotiationFact.usedLegacyFallback && (
                          <span
                            className="badge badge-muted"
                            data-testid="close-fact-legacy-fallback"
                          >
                            兼容模式关闭
                          </span>
                        )}
                      </div>
                      <span className="close-result-fact-detail">
                        {negotiationFact.detail}
                      </span>
                      {outcome === "exited_gracefully" &&
                        negotiationFact.outputCid && (
                          <div
                            className="close-result-output-row"
                            data-testid="close-fact-output-cid"
                          >
                            <span
                              className="mono"
                              title={negotiationFact.outputCid}
                            >
                              {shortCid(negotiationFact.outputCid)}
                            </span>
                            <CopyContentLinkAction
                              cid={negotiationFact.outputCid}
                              compact
                            />
                          </div>
                        )}
                    </dd>
                  </div>

                  <div
                    className="close-result-fact-row"
                    data-testid="close-fact-process"
                  >
                    <dt>进程退出</dt>
                    <dd>
                      <span className={toneBadgeClass(processFact.tone)}>
                        {processFact.label}
                      </span>
                      <span className="close-result-fact-detail">
                        {processFact.detail}
                      </span>
                    </dd>
                  </div>

                  <div
                    className="close-result-fact-row"
                    data-testid="close-fact-cleanup"
                  >
                    <dt>记录与输出清理</dt>
                    <dd>
                      <span className={toneBadgeClass(cleanupFact.tone)}>
                        {cleanupFact.label}
                      </span>
                      <span className="close-result-fact-detail">
                        {cleanupFact.detail}
                      </span>
                      {cleanupFact.blockingRefs.length > 0 && (
                        <ul className="plain-list mono close-result-refs">
                          {cleanupFact.blockingRefs.map((ref) => (
                            <li key={ref}>{ref}</li>
                          ))}
                        </ul>
                      )}
                    </dd>
                  </div>
                </dl>

                {matchedLastOp.error &&
                  matchedLastOp.error !== negotiationFact.appReason && (
                    <div className="alert-banner close-result-error">
                      <strong>失败 / 告警原因：</strong>
                      {matchedLastOp.error}
                    </div>
                  )}

                {hasFollowUpActions && (
                  <div className="row-actions close-result-actions">
                    {showVerifyBtn && onVerifyStatus && (
                      <button
                        type="button"
                        className="btn btn-primary btn-sm"
                        disabled={busy}
                        data-testid="close-result-verify-btn"
                        onClick={onVerifyStatus}
                      >
                        <RefreshCw size={13} aria-hidden="true" />
                        刷新核验状态
                      </button>
                    )}

                    {showReturnToAppBtn && (
                      <button
                        type="button"
                        className={
                          outcome === "rejected"
                            ? "btn btn-primary btn-sm"
                            : "btn btn-ghost btn-sm"
                        }
                        disabled={busy}
                        data-testid="close-result-return-app-btn"
                        onClick={handleReturnToApp}
                      >
                        回到应用
                      </button>
                    )}

                    {showRetryCloseBtn && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={busy}
                        data-testid="close-result-retry-close-btn"
                        onClick={(event) => {
                          onRequestClose(
                            actionSessionId,
                            "close",
                            event.currentTarget,
                          );
                        }}
                      >
                        重试关闭
                      </button>
                    )}

                    {showForceKillBtn && (
                      <button
                        type="button"
                        className="btn btn-danger btn-sm"
                        disabled={busy}
                        data-testid="close-result-force-kill-btn"
                        onClick={(event) => {
                          onRequestClose(
                            actionSessionId,
                            "kill",
                            event.currentTarget,
                          );
                        }}
                      >
                        强制终止
                      </button>
                    )}

                    {showLogsBtn && logRunId && (
                      <button
                        type="button"
                        className="btn btn-ghost btn-sm"
                        disabled={busy}
                        data-testid="close-result-logs-btn"
                        onClick={() => {
                          onOpenLogs(logRunId);
                        }}
                      >
                        <Terminal size={13} aria-hidden="true" />
                        查看日志（Logs）
                      </button>
                    )}
                  </div>
                )}
              </div>
            );
          })()}

        {detailLoading && (
          <p className="muted" role="status">
            正在加载会话控制详情…
          </p>
        )}

        {detailError && (
          <div className="alert-banner alert-banner-row" role="alert">
            <span>
              <strong>会话详情加载失败：</strong>
              {detailError}
            </span>
            <button
              type="button"
              className="icon-btn"
              aria-label="重试加载详情"
              title="重试加载详情"
              onClick={onRetryDetail}
            >
              <RefreshCw size={14} aria-hidden="true" />
            </button>
          </div>
        )}

        {matchedDetail && matchedDetail.session.checkpoints.length > 0 && (
          <div className="sub-block">
            <h4>已观测检查点（非最终提交或持久固定）</h4>
            <ul className="plain-list mono">
              {matchedDetail.session.checkpoints.map((cp) => (
                <li key={`${cp.bundleCid}:${cp.revision}`}>
                  rev {cp.revision} · {shortCid(cp.bundleCid)} · {cp.createdAt}
                </li>
              ))}
            </ul>
          </div>
        )}

        <details className="session-tech-disclosure">
          <summary className="session-disclosure-summary">技术详情</summary>
          <div className="session-disclosure-body">
            <dl className="inspector-info-list">
              <div className="inspector-info-row inspector-info-row-stack">
                <dt>Run ID</dt>
                <dd className="mono inspector-value">{entry.runId ?? "—"}</dd>
              </div>
              <div className="inspector-info-row inspector-info-row-stack">
                <dt>Session ID</dt>
                <dd className="mono inspector-value">
                  {entry.sessionId ?? "—"}
                </dd>
              </div>
              {effectiveLegacySessionId && (
                <div className="inspector-info-row inspector-info-row-stack">
                  <dt>Legacy Session ID</dt>
                  <dd className="mono inspector-value">
                    {effectiveLegacySessionId}
                  </dd>
                </div>
              )}
              <div className="inspector-info-row">
                <dt>Origin / Phase</dt>
                <dd className="mono inspector-value">
                  {entry.origin} · {entry.phase}
                  {entry.sessionStatus ? ` · ${entry.sessionStatus}` : ""}
                </dd>
              </div>
              <div className="inspector-info-row inspector-info-row-stack">
                <dt>App CID</dt>
                <dd className="mono inspector-value">{entry.appCid ?? "—"}</dd>
              </div>
              <div className="inspector-info-row inspector-info-row-stack">
                <dt>Input CID</dt>
                <dd className="mono inspector-value">
                  {entry.inputCid ?? "—"}
                </dd>
              </div>
              <div className="inspector-info-row inspector-info-row-stack">
                <dt>Output CID</dt>
                <dd className="mono inspector-value">
                  {entry.outputCid ?? "—"}
                </dd>
              </div>
              {effectiveOutputPath && (
                <div className="inspector-info-row inspector-info-row-stack">
                  <dt>Output Path</dt>
                  <dd className="mono inspector-value">
                    {effectiveOutputPath}
                  </dd>
                </div>
              )}
              {entry.candidateOutputCid && (
                <div className="inspector-info-row inspector-info-row-stack">
                  <dt>Candidate Output CID</dt>
                  <dd className="mono inspector-value">
                    {entry.candidateOutputCid}
                  </dd>
                </div>
              )}
              {effectiveConfirmedCid && (
                <div className="inspector-info-row inspector-info-row-stack">
                  <dt>Confirmed CID</dt>
                  <dd className="mono inspector-value">
                    {effectiveConfirmedCid}
                  </dd>
                </div>
              )}
              <div className="inspector-info-row">
                <dt>Revision / Checkpoints</dt>
                <dd className="mono inspector-value">
                  rev={String(entry.revision ?? "unknown")}
                  {entry.lastSavedRevision !== undefined &&
                  entry.lastSavedRevision !== null
                    ? ` · savedRev=${String(entry.lastSavedRevision)}`
                    : ""}{" "}
                  · cp={entry.checkpointsCount}
                </dd>
              </div>
              <div className="inspector-info-row">
                <dt>PID / Alive</dt>
                <dd className="mono inspector-value">
                  pid={String(entry.pid ?? "unknown")} · alive=
                  {String(entry.processAlive ?? "unknown")}
                </dd>
              </div>
              <div className="inspector-info-row">
                <dt>Retention / Metadata</dt>
                <dd className="mono inspector-value">
                  {entry.retentionState} · {entry.metadataSource}
                </dd>
              </div>
            </dl>
          </div>
        </details>
      </section>
    </aside>
  );
}
