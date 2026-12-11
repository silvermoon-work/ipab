import { AlertCircle, CheckCircle2, Info, X } from "lucide-react";
import { cn } from "../api.js";

export type ToastTone = "ok" | "err" | "info";

export interface ToastItem {
  id: number;
  message: string;
  tone: ToastTone;
}

export function ToastStack({
  toasts,
  onDismiss,
}: {
  toasts: readonly ToastItem[];
  onDismiss: (id: number) => void;
}) {
  return (
    <div
      aria-live="polite"
      className="pointer-events-none fixed bottom-5 right-5 z-50 flex w-[calc(100%-2.5rem)] max-w-sm flex-col gap-2"
    >
      {toasts.map((toast) => {
        const Icon =
          toast.tone === "ok"
            ? CheckCircle2
            : toast.tone === "err"
              ? AlertCircle
              : Info;
        return (
          <div
            key={toast.id}
            role={toast.tone === "err" ? "alert" : "status"}
            className={cn(
              "ui-popover-enter pointer-events-auto flex items-start gap-2.5 rounded-xl border px-3.5 py-2.5 text-xs font-medium shadow-lg backdrop-blur-xs",
              toast.tone === "ok" &&
                "border-emerald-200 bg-emerald-50/95 text-emerald-900 dark:border-emerald-800/80 dark:bg-emerald-950/95 dark:text-emerald-100",
              toast.tone === "err" &&
                "border-rose-200 bg-rose-50/95 text-rose-900 dark:border-rose-800/80 dark:bg-rose-950/95 dark:text-rose-100",
              toast.tone === "info" &&
                "border-blue-200 bg-white/95 text-slate-900 dark:border-slate-700 dark:bg-slate-900/95 dark:text-slate-100",
            )}
          >
            <Icon
              className={cn(
                "mt-0.5 h-4 w-4 shrink-0",
                toast.tone === "ok" && "text-emerald-600 dark:text-emerald-400",
                toast.tone === "err" && "text-rose-600 dark:text-rose-400",
                toast.tone === "info" && "text-blue-600 dark:text-blue-400",
              )}
            />
            <span className="min-w-0 flex-1 break-words leading-relaxed">
              {toast.message}
            </span>
            <button
              type="button"
              onClick={() => {
                onDismiss(toast.id);
              }}
              aria-label="Dismiss notification"
              className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md text-current/60 transition-colors hover:bg-black/5 hover:text-current dark:hover:bg-white/10"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}
