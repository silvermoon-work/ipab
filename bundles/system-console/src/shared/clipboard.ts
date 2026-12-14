export type ClipboardCopyResult =
  | { readonly ok: true; readonly method: "clipboard-api" | "exec-command" }
  | { readonly ok: false; readonly reason: string };

function errorReason(cause: unknown): string {
  if (cause instanceof Error && cause.message.trim().length > 0) {
    return cause.message;
  }
  return "当前环境不允许自动写入剪贴板";
}

/**
 * Three-tier honest clipboard copy:
 * 1. navigator.clipboard.writeText
 * 2. Hidden readOnly textarea + document.execCommand("copy") (only true counts as success)
 * 3. Explicit failure so UI renders a manual readOnly input without false success
 */
export async function copyTextWithFallback(
  text: string,
): Promise<ClipboardCopyResult> {
  let primaryReason = "剪贴板 API 不可用";

  const clip =
    typeof navigator !== "undefined"
      ? (navigator.clipboard as
          { writeText?: (t: string) => Promise<void> } | undefined)
      : undefined;
  if (typeof clip?.writeText === "function") {
    try {
      await clip.writeText(text);
      return { ok: true, method: "clipboard-api" };
    } catch (cause) {
      primaryReason = errorReason(cause);
    }
  }

  if (
    typeof document !== "undefined" &&
    typeof document.execCommand === "function"
  ) {
    const textarea = document.createElement("textarea");
    textarea.value = text;
    textarea.readOnly = true;
    textarea.setAttribute("aria-hidden", "true");
    textarea.style.position = "fixed";
    textarea.style.top = "0";
    textarea.style.left = "0";
    textarea.style.width = "1px";
    textarea.style.height = "1px";
    textarea.style.opacity = "0";
    textarea.style.pointerEvents = "none";

    document.body.appendChild(textarea);
    try {
      textarea.focus({ preventScroll: true });
      textarea.select();
      textarea.setSelectionRange(0, text.length);
      const copied = document.execCommand("copy");
      if (copied) {
        return { ok: true, method: "exec-command" };
      }
      return {
        ok: false,
        reason: primaryReason,
      };
    } catch (cause) {
      return { ok: false, reason: errorReason(cause) };
    } finally {
      textarea.remove();
    }
  }

  return { ok: false, reason: primaryReason };
}
