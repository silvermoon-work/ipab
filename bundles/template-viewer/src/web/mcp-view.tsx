import { createElement, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  bootViewerView,
  type BootViewerViewOptions,
  type McpAppHostContext,
  type ViewerViewMount,
  type ViewerViewRuntime,
} from "@ipab/open-sdk/viewer/view";
import {
  isTemplateBundleViewData,
  type TemplateBundleViewData,
} from "../shared/model.js";
import { viewer } from "../shared/viewer.js";

const APP_NAME = "ipab-template-viewer";
const APP_VERSION = "0.0.0";

function resolveTheme(context: McpAppHostContext, fallback: string): string {
  return typeof context.theme === "string" && context.theme.length > 0
    ? context.theme
    : fallback;
}

function renderStartupError(container: HTMLElement, message: string): void {
  const doc = container.ownerDocument;
  const shell = doc.createElement("div");
  shell.className = "mcp-template-shell";
  shell.setAttribute("data-theme", "light");
  const alert = doc.createElement("p");
  alert.className = "tv-render-error";
  alert.setAttribute("role", "alert");
  alert.textContent = message;
  shell.append(alert);
  container.replaceChildren(shell);
}

export interface McpTemplateAppProps {
  readonly runtime: ViewerViewRuntime<TemplateBundleViewData>;
}

export function McpTemplateApp({ runtime }: McpTemplateAppProps) {
  const [data, setData] = useState<TemplateBundleViewData | null>(() =>
    isTemplateBundleViewData(runtime.current.model)
      ? runtime.current.model
      : null,
  );
  const [error, setError] = useState<string>(() =>
    isTemplateBundleViewData(runtime.current.model)
      ? ""
      : "Invalid template viewer payload.",
  );
  const [theme, setTheme] = useState<string>(() =>
    resolveTheme(runtime.hostContext, "light"),
  );

  useEffect(() => {
    const unsubState = runtime.subscribe((next) => {
      if (isTemplateBundleViewData(next.model)) {
        setData(next.model);
        setError("");
      } else {
        setError("Invalid template viewer payload.");
      }
    });
    const unsubHost = runtime.subscribeHostContext((context) => {
      setTheme((prev) => resolveTheme(context, prev));
    });
    return () => {
      unsubState();
      unsubHost();
    };
  }, [runtime]);

  return (
    <div className="mcp-template-shell" data-theme={theme}>
      {error && (
        <p className="tv-render-error" role="alert">
          {error}
        </p>
      )}
      {data
        ? createElement(viewer, { data })
        : !error && (
            <p className="tv-empty" role="status">
              Loading template preview...
            </p>
          )}
    </div>
  );
}

export const mountTemplateView: ViewerViewMount<
  TemplateBundleViewData,
  HTMLElement
> = (container, runtime) => {
  const root = createRoot(container);
  root.render(createElement(McpTemplateApp, { runtime }));
  return () => {
    root.unmount();
  };
};

export interface MountMcpTemplateViewOptions {
  readonly boot?: typeof bootViewerView;
  readonly window?: BootViewerViewOptions<
    TemplateBundleViewData,
    HTMLElement
  >["window"];
  readonly document?: BootViewerViewOptions<
    TemplateBundleViewData,
    HTMLElement
  >["document"];
  readonly targetOrigin?: string;
  readonly requestTimeoutMs?: number;
  readonly debounceMs?: number;
  readonly fallbackPollIntervalMs?: number;
}

export async function mountMcpTemplateView(
  container: HTMLElement,
  options: MountMcpTemplateViewOptions = {},
): Promise<{ dispose(): void }> {
  const boot = options.boot ?? bootViewerView;
  try {
    return await boot<TemplateBundleViewData, HTMLElement>({
      appInfo: { name: APP_NAME, version: APP_VERSION },
      container,
      mount: mountTemplateView,
      ...(options.window ? { window: options.window } : {}),
      ...(options.document ? { document: options.document } : {}),
      ...(options.targetOrigin !== undefined
        ? { targetOrigin: options.targetOrigin }
        : {}),
      ...(options.requestTimeoutMs !== undefined
        ? { requestTimeoutMs: options.requestTimeoutMs }
        : {}),
      ...(options.debounceMs !== undefined
        ? { debounceMs: options.debounceMs }
        : {}),
      ...(options.fallbackPollIntervalMs !== undefined
        ? { fallbackPollIntervalMs: options.fallbackPollIntervalMs }
        : {}),
    });
  } catch (reason: unknown) {
    renderStartupError(
      container,
      reason instanceof Error
        ? reason.message
        : "Template viewer startup failed.",
    );
    throw reason;
  }
}

if (typeof document !== "undefined") {
  const host = document.getElementById("ipab-mcp-viewer");
  if (host) {
    void mountMcpTemplateView(host).catch(() => {});
  }
}
