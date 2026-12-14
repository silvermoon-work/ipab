import { useEffect } from "react";
import { AlertTriangle, ChevronLeft, RefreshCw, Terminal } from "lucide-react";
import {
  formatCidContentLink,
  shortCid,
  type CloseOperationResponse,
  type ConsoleCloseAction,
  type RunEntry,
  type SessionDetailResponse,
} from "./model.js";
import { CopyContentLinkAction } from "./CopyContentLinkAction.js";
import {
  closeActionDefaultLabel,
  closeOperationStatusLabel,
  deriveRuntimeStatus,
  deriveSaveOutputStatus,
  describeCleanupFact,
  describeProcessExitFact,
  describeSaveConfirmationFact,
  formatExactTimestamp,
  formatLaunchCommand,
  formatSessionDuration,
  isDangerousCloseAction,
  isForceOrCleanupAction,
  isNormalCloseAction,
  retentionStateLabel,
  sessionPrimaryTitle,
  sessionSourceLabel,
  toneBadgeClass,
} from "./sessions-model.js";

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
  readonly onRetryDetail: () => void;
  readonly onVerifyStatus?: () => void;
  readonly onOpenLogs: (runId: string) => void;
  readonly onRequestClose: (
    sessionId: string,
    action: ConsoleCloseAction,
    triggerEl?: HTMLElement | null,
  ) => void;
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
  onRetryDetail,
  onVerifyStatus,
  onOpenLogs,
  onRequestClose,
}: SessionInspectorProps) {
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

  const runtime = deriveRuntimeStatus(entry);
  const saveOutput = deriveSaveOutputStatus(entry);
  const primaryTitle = sessionPrimaryTitle(entry);
  const sourceLabel = sessionSourceLabel(entry);
  const launchCmd = formatLaunchCommand(entry);
  const duration = formatSessionDuration(entry.startedAt, entry.endedAt);

  const effectiveReason = entry.sessionReason ?? matchedDetail?.session.reason;
  const effectiveError = entry.error ?? matchedDetail?.session.error ?? null;
  const effectivePendingDraft =
    entry.pendingDraft ?? matchedDetail?.session.pendingDraft ?? null;
  const effectivePublished =
    entry.published ?? matchedDetail?.session.published ?? null;
  const effectiveConfirmedCid =
    entry.confirmedCid ?? matchedDetail?.session.confirmedCid ?? null;
  const effectiveOutputPath =
    entry.outputPath ?? matchedDetail?.session.outputPath ?? null;

  const hasSeparateCandidate =
    Boolean(entry.candidateOutputCid) &&
    entry.candidateOutputCid !== entry.outputCid;

  const allowedActions =
    matchedDetail && !matchedDetail.session.isSelf
      ? matchedDetail.session.allowedCloseActions
      : [];
  const normalActions = allowedActions.filter((opt) =>
    isNormalCloseAction(opt.action),
  );
  const forceAndCleanupActions = allowedActions.filter((opt) =>
    isForceOrCleanupAction(opt.action),
  );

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
          ? "inspector-panel sessions-inspector-panel inspector-panel-narrow"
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
        <h3 className="session-inspector-title">{primaryTitle}</h3>
        <div className="badge-row">
          <span className={toneBadgeClass(runtime.tone)}>{runtime.label}</span>
          <span className={toneBadgeClass(saveOutput.tone)}>
            {saveOutput.label}
          </span>
        </div>
      </header>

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
            <dt>结束时间</dt>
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

          {matchedDetail &&
            !matchedDetail.session.isSelf &&
            normalActions.map((opt) => (
              <button
                key={opt.action}
                type="button"
                className={
                  opt.action === "discard"
                    ? "btn btn-danger btn-sm"
                    : opt.action === "cleanup"
                      ? "btn btn-ghost btn-sm"
                      : "btn btn-primary btn-sm"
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
                      {opt.label || closeActionDefaultLabel(opt.action)}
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
            const opBadge = closeOperationStatusLabel(matchedLastOp.status);
            const saveFact = describeSaveConfirmationFact(matchedLastOp);
            const processFact = describeProcessExitFact(matchedLastOp);
            const cleanupFact = describeCleanupFact(matchedLastOp);
            return (
              <div
                className="close-result-panel"
                role="status"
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
                    data-testid="close-fact-save"
                  >
                    <dt>保存确认</dt>
                    <dd>
                      <span className={toneBadgeClass(saveFact.tone)}>
                        {saveFact.label}
                      </span>
                      <span className="close-result-fact-detail">
                        {saveFact.detail}
                      </span>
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

                {matchedLastOp.error && (
                  <div className="alert-banner close-result-error">
                    <strong>失败 / 告警原因：</strong>
                    {matchedLastOp.error}
                  </div>
                )}

                {matchedLastOp.status === "uncertain" && onVerifyStatus && (
                  <div className="row-actions close-result-actions">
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
