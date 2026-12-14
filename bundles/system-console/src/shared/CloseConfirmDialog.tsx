import { useEffect, useRef } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import {
  shortCid,
  type CloseActionOption,
  type ClosePreviewResponse,
  type ConsoleCloseAction,
} from "./model.js";
import {
  closeActionConfirmButtonLabel,
  closeActionDefaultConsequence,
  closeActionDefaultLabel,
  closeActionModalTitle,
  isDangerousCloseAction,
  outputGuardStatusLabel,
} from "./sessions-model.js";

export interface CloseCommitErrorState {
  readonly code: "CONSOLE_STALE_TARGET" | "CONSOLE_CONFIRMATION_EXPIRED";
  readonly message: string;
}

export interface CloseConfirmDialogProps {
  readonly action: ConsoleCloseAction;
  readonly preview: ClosePreviewResponse;
  readonly targetTitle?: string | null;
  readonly busy: boolean;
  readonly commitError: CloseCommitErrorState | null;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
  readonly onSwitchAction: (nextAction: ConsoleCloseAction) => void;
  readonly onRepreview: () => void;
}

export function CloseConfirmDialog({
  action,
  preview,
  targetTitle,
  busy,
  commitError,
  onCancel,
  onConfirm,
  onSwitchAction,
  onRepreview,
}: CloseConfirmDialogProps) {
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    cancelBtnRef.current?.focus();
  }, [preview.ticket, action]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        onCancel();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [onCancel]);

  const allowedActions: readonly CloseActionOption[] = Array.isArray(
    preview.allowedActions,
  )
    ? preview.allowedActions
    : [];
  const currentOption = allowedActions.find((item) => item.action === action);
  const consequence =
    currentOption?.consequence ?? closeActionDefaultConsequence(action);

  const hasDirtySave = allowedActions.some((item) => item.action === "save");
  const hasDirtyDiscard = allowedActions.some(
    (item) => item.action === "discard",
  );
  const showDirtyThreeWay =
    (action === "save" || action === "discard") &&
    hasDirtySave &&
    hasDirtyDiscard;
  const alternativeDirtyAction: ConsoleCloseAction | null = showDirtyThreeWay
    ? action === "save"
      ? "discard"
      : "save"
    : null;

  const outputGuard = preview.outputGuard ?? null;
  const guardBlocked =
    action === "remove-with-output" &&
    outputGuard !== null &&
    !outputGuard.eligible;

  const confirmDisabled = busy || guardBlocked || commitError !== null;
  const dangerConfirm = isDangerousCloseAction(action);

  const displayOutputPath =
    outputGuard?.path ?? preview.target.outputPath ?? null;

  return (
    <div
      className="modal-backdrop"
      role="dialog"
      aria-modal="true"
      aria-labelledby="close-confirm-title"
      data-testid="close-confirm-dialog"
    >
      <div className="modal-card close-modal-card">
        <h2 id="close-confirm-title">{closeActionModalTitle(action)}</h2>

        <div className="close-modal-meta">
          {targetTitle && (
            <div className="close-modal-target-title">{targetTitle}</div>
          )}
          <p className="mono close-modal-line">
            session={preview.target.sessionId} · run=
            {preview.target.runId ?? "—"} · app=
            {shortCid(preview.target.appCid)}
          </p>
          <p className="mono close-modal-line">
            status={preview.target.status} · revision=
            {String(preview.target.revision ?? "unknown")} · dirty=
            {String(preview.target.dirty ?? "unknown")} · controlVersion=
            {preview.controlVersion}
          </p>
          {displayOutputPath && (
            <p className="mono close-modal-line">
              outputPath={displayOutputPath}
            </p>
          )}
        </div>

        <div className="close-modal-consequence">
          <strong>操作后果：</strong>
          <span>{consequence}</span>
        </div>

        {showDirtyThreeWay && (
          <div
            className="notice-banner close-modal-dirty-note"
            role="status"
            data-testid="close-dirty-three-way"
          >
            <span>
              当前会话存在未保存修改，请在「先保存再关闭 / 放弃草稿关闭 /
              取消」中明确选择。
            </span>
          </div>
        )}

        {guardBlocked && (
          <div
            className="alert-banner close-modal-guard"
            role="alert"
            data-testid="close-output-guard-alert"
          >
            <div className="close-modal-guard-head">
              <AlertTriangle size={15} aria-hidden="true" />
              <strong>{outputGuardStatusLabel(outputGuard.status)}</strong>
            </div>
            {outputGuard.reason && (
              <p className="close-modal-guard-reason">{outputGuard.reason}</p>
            )}
            {outputGuard.path && (
              <div className="mono close-modal-line">
                目标路径：{outputGuard.path}
              </div>
            )}
            {outputGuard.blockingRefs.length > 0 && (
              <div className="close-modal-refs">
                <div className="close-modal-refs-title">
                  阻断引用（{outputGuard.blockingRefs.length}）：
                </div>
                <ul className="plain-list mono close-modal-refs-list">
                  {outputGuard.blockingRefs.map((ref) => (
                    <li key={ref}>{ref}</li>
                  ))}
                </ul>
              </div>
            )}
          </div>
        )}

        {commitError && (
          <div
            className="alert-banner close-modal-commit-error"
            role="alert"
            data-testid="close-commit-error-alert"
          >
            <div>
              <strong>
                {commitError.code === "CONSOLE_STALE_TARGET"
                  ? "目标状态已漂移（CONSOLE_STALE_TARGET）："
                  : "确认票据已过期（CONSOLE_CONFIRMATION_EXPIRED）："}
              </strong>
              <span>{commitError.message}</span>
            </div>
            <p className="close-modal-guard-reason">
              当前确认票据已失效，请重新预览最新状态后再决定是否提交。
            </p>
          </div>
        )}

        {preview.warnings.length > 0 && (
          <ul className="plain-list close-modal-warnings">
            {preview.warnings.map((warning) => (
              <li key={warning}>{warning}</li>
            ))}
          </ul>
        )}

        <p className="muted mono close-modal-line">
          票据过期时间：{preview.expiresAt}
        </p>

        <div className="row-actions close-modal-actions">
          <button
            ref={cancelBtnRef}
            type="button"
            className="btn btn-ghost"
            data-testid="close-confirm-cancel"
            onClick={onCancel}
          >
            取消
          </button>

          {alternativeDirtyAction && (
            <button
              type="button"
              className={
                alternativeDirtyAction === "discard"
                  ? "btn btn-danger"
                  : "btn btn-ghost"
              }
              disabled={busy}
              data-testid="close-switch-dirty-action"
              onClick={() => {
                onSwitchAction(alternativeDirtyAction);
              }}
            >
              改用{closeActionDefaultLabel(alternativeDirtyAction)}
            </button>
          )}

          {guardBlocked && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              data-testid="close-switch-remove-only"
              onClick={() => {
                onSwitchAction("remove");
              }}
            >
              改用仅移除记录
            </button>
          )}

          {commitError && (
            <button
              type="button"
              className="btn btn-primary"
              disabled={busy}
              data-testid="close-repreview-btn"
              onClick={onRepreview}
            >
              <RefreshCw size={13} aria-hidden="true" />
              重新预览
            </button>
          )}

          <button
            type="button"
            className={dangerConfirm ? "btn btn-danger" : "btn btn-primary"}
            disabled={confirmDisabled}
            data-testid="close-confirm-submit"
            onClick={onConfirm}
          >
            {closeActionConfirmButtonLabel(action)}
          </button>
        </div>
      </div>
    </div>
  );
}
