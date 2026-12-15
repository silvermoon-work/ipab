import { useEffect, useRef } from "react";
import { AlertTriangle, RefreshCw } from "lucide-react";
import {
  type CloseActionOption,
  type ClosePreviewResponse,
  type ConsoleCloseAction,
} from "./model.js";
import {
  closeActionConfirmButtonLabel,
  closeActionDefaultConsequence,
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
  readonly onConfirm: (chosenAction: ConsoleCloseAction) => void;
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
    action === "close" || action === "kill"
      ? closeActionDefaultConsequence(action)
      : (currentOption?.consequence ?? closeActionDefaultConsequence(action));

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
          <div className="close-modal-target-title">
            {targetTitle || preview.target.sessionId}
          </div>
          {displayOutputPath && (
            <p className="mono close-modal-line">
              输出路径：{displayOutputPath}
            </p>
          )}
        </div>

        {action === "kill" ? (
          <div
            className="alert-banner close-modal-danger-banner"
            role="alert"
            data-testid="close-kill-warning"
          >
            <div className="close-modal-guard-head">
              <AlertTriangle size={15} aria-hidden="true" />
              <strong>注意</strong>
            </div>
            <p className="close-modal-guard-reason">{consequence}</p>
          </div>
        ) : (
          <p className="close-modal-consequence">{consequence}</p>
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
            <p className="close-modal-guard-reason">
              {commitError.code === "CONSOLE_STALE_TARGET"
                ? "会话状态已变化，请重新预览后再操作。"
                : "确认已超时，请重新预览。"}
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
            onClick={() => {
              onConfirm(action);
            }}
          >
            {closeActionConfirmButtonLabel(action)}
          </button>
        </div>
      </div>
    </div>
  );
}
