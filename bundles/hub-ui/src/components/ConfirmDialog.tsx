import { useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { cn } from "../api.js";
import { Button, DialogModal, Input } from "./ui/primitives.js";

export interface ConfirmDialogRequest {
  title: string;
  description?: string;
  danger?: boolean;
  confirmLabel: string;
  paragraphs: Array<{ text: string; muted?: boolean; alert?: boolean }>;
  codeText?: string;
  requireTypedMatch?: string;
  onConfirm: () => Promise<void>;
}

export function ConfirmDialog({
  request,
  onClose,
  onError,
}: {
  request: ConfirmDialogRequest | null;
  onClose: () => void;
  onError: (message: string) => void;
}) {
  const [typed, setTyped] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    setTyped("");
    setSubmitting(false);
  }, [request]);

  const matchRequired = request?.requireTypedMatch;
  const confirmDisabled =
    submitting ||
    (matchRequired !== undefined && typed.trim() !== matchRequired);

  const handleConfirm = async () => {
    if (!request) return;
    setSubmitting(true);
    try {
      await request.onConfirm();
      onClose();
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : String(cause));
      setSubmitting(false);
    }
  };

  return (
    <DialogModal
      open={request !== null}
      onOpenChange={(nextOpen) => {
        if (!nextOpen && !submitting) onClose();
      }}
      title={
        <span className="inline-flex items-center gap-2">
          {request?.danger ? (
            <AlertTriangle className="h-4 w-4 text-rose-600 dark:text-rose-400" />
          ) : null}
          <span>{request?.title ?? ""}</span>
        </span>
      }
      {...(request?.description !== undefined
        ? { description: request.description }
        : {})}
      footer={
        <>
          <Button variant="outline" disabled={submitting} onClick={onClose}>
            Cancel
          </Button>
          <Button
            variant={request?.danger ? "destructive" : "primary"}
            disabled={confirmDisabled}
            onClick={() => {
              void handleConfirm();
            }}
          >
            {submitting ? "Working…" : (request?.confirmLabel ?? "Confirm")}
          </Button>
        </>
      }
    >
      {request?.paragraphs.map((p, idx) => (
        <p
          key={idx}
          className={cn(
            "text-sm leading-relaxed break-words",
            p.alert &&
              "rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-rose-800 dark:border-rose-900/80 dark:bg-rose-950/60 dark:text-rose-200",
            p.muted && "text-xs text-slate-500 dark:text-slate-400",
          )}
        >
          {p.text}
        </p>
      ))}
      {request?.codeText ? (
        <div className="rounded-lg border border-slate-200 bg-slate-50 px-3 py-2 font-mono text-xs break-all text-slate-800 dark:border-slate-800 dark:bg-slate-950 dark:text-slate-200">
          {request.codeText}
        </div>
      ) : null}
      {matchRequired !== undefined ? (
        <div className="space-y-1.5 pt-1">
          <label
            htmlFor="confirm-typed-match"
            className="block text-xs font-medium text-slate-600 dark:text-slate-300"
          >
            Type{" "}
            <code className="rounded bg-slate-100 px-1.5 py-0.5 font-mono text-rose-700 dark:bg-slate-800 dark:text-rose-300">
              {matchRequired}
            </code>{" "}
            to confirm:
          </label>
          <Input
            id="confirm-typed-match"
            type="text"
            autoComplete="off"
            className="font-mono text-xs"
            placeholder={matchRequired}
            value={typed}
            onChange={(e) => {
              setTyped(e.target.value);
            }}
          />
        </div>
      ) : null}
    </DialogModal>
  );
}
