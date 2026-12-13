import { useEffect, useRef, useState } from "react";
import { Check, Copy } from "lucide-react";
import { copyTextWithFallback } from "./clipboard.js";
import { formatCidContentLink } from "./model.js";

export interface CopyContentLinkActionProps {
  readonly cid: string | null;
  readonly contentLink?: string | null;
  readonly unavailable?: boolean;
  readonly compact?: boolean;
}

type CopyState =
  | { readonly kind: "idle" }
  | { readonly kind: "copied" }
  | { readonly kind: "failed"; readonly reason: string };

export function CopyContentLinkAction({
  cid,
  contentLink,
  unavailable = false,
  compact = false,
}: CopyContentLinkActionProps) {
  const link = contentLink ?? formatCidContentLink(cid);
  const [state, setState] = useState<CopyState>({ kind: "idle" });
  const manualInputRef = useRef<HTMLInputElement | null>(null);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    setState({ kind: "idle" });
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
  }, [link]);

  useEffect(() => {
    return () => {
      if (timerRef.current) {
        clearTimeout(timerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (state.kind === "failed" && manualInputRef.current) {
      manualInputRef.current.focus();
      manualInputRef.current.select();
    }
  }, [state]);

  const handleCopy = async () => {
    if (!link) return;
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    const result = await copyTextWithFallback(link);
    if (result.ok) {
      setState({ kind: "copied" });
      timerRef.current = setTimeout(() => {
        setState({ kind: "idle" });
        timerRef.current = null;
      }, 2500);
    } else {
      setState({ kind: "failed", reason: result.reason });
    }
  };

  return (
    <div className="copy-link-block">
      <button
        type="button"
        className={compact ? "btn btn-primary btn-sm" : "btn btn-primary"}
        disabled={!link}
        onClick={() => void handleCopy()}
      >
        {state.kind === "copied" ? (
          <Check size={14} aria-hidden="true" className="btn-icon" />
        ) : (
          <Copy size={14} aria-hidden="true" className="btn-icon" />
        )}
        <span>复制 CID 内容链接</span>
      </button>

      {state.kind === "copied" && (
        <div
          className="copy-status copy-status-ok"
          role="status"
          aria-live="polite"
        >
          已复制 CID 内容链接
        </div>
      )}

      {state.kind === "failed" && link && (
        <div
          className="copy-status copy-status-fail"
          role="status"
          aria-live="polite"
        >
          <p className="copy-fail-text">
            无法自动写入剪贴板（{state.reason}），请手动复制下方链接：
          </p>
          <input
            ref={manualInputRef}
            type="text"
            readOnly
            value={link}
            aria-label="手动复制 CID 内容链接"
            className="copy-manual-input mono"
            onFocus={(event) => {
              event.currentTarget.select();
            }}
          />
        </div>
      )}

      {unavailable && link && (
        <p className="copy-unavailable-hint">
          当前记录的内容暂不可用，复制的 CID 链接可能暂时无法被读取。
        </p>
      )}
    </div>
  );
}
