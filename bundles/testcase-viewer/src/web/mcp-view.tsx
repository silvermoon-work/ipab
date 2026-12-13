import { createElement, useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  bootViewerView,
  type BootViewerViewOptions,
  type McpAppHostContext,
  type ViewerViewMount,
  type ViewerViewRuntime,
  type ViewerViewState,
} from "@ipab/open-sdk/viewer/view";
import {
  formatFocusContext,
  type CaseFocusRegion,
  type CaseViewData,
} from "../shared/model.js";
import { CaseViewer } from "../shared/viewer.js";

const APP_NAME = "ipab-testcase-viewer";
const APP_VERSION = "0.0.0";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function isCaseViewData(value: unknown): value is CaseViewData {
  if (!isRecord(value)) return false;
  return (
    isRecord(value["testcase"]) && typeof value["assertionSource"] === "string"
  );
}

function resolveTheme(context: McpAppHostContext, fallback: string): string {
  return typeof context.theme === "string" && context.theme.length > 0
    ? context.theme
    : fallback;
}

function renderStartupError(container: HTMLElement, message: string): void {
  const doc = container.ownerDocument;
  const shell = doc.createElement("div");
  shell.className = "mcp-case-shell";
  shell.setAttribute("data-theme", "light");
  const alert = doc.createElement("p");
  alert.className = "mcp-error";
  alert.setAttribute("role", "alert");
  alert.textContent = message;
  shell.append(alert);
  container.replaceChildren(shell);
}

export interface McpCaseAppProps {
  readonly runtime: ViewerViewRuntime<CaseViewData>;
}

export function McpCaseApp({ runtime }: McpCaseAppProps) {
  const [state, setState] = useState<ViewerViewState<CaseViewData>>(
    () => runtime.current,
  );
  const [selectedRegion, setSelectedRegion] = useState<CaseFocusRegion | null>(
    null,
  );
  const [theme, setTheme] = useState<string>(() =>
    resolveTheme(runtime.hostContext, "light"),
  );
  const stateRef = useRef<ViewerViewState<CaseViewData>>(state);

  useEffect(() => {
    const unsubState = runtime.subscribe((next) => {
      stateRef.current = next;
      setState(next);
    });
    const unsubHost = runtime.subscribeHostContext((context) => {
      setTheme((prev) => resolveTheme(context, prev));
    });
    return () => {
      unsubState();
      unsubHost();
    };
  }, [runtime]);

  const handleSelectRegion = useCallback(
    (region: CaseFocusRegion | null) => {
      setSelectedRegion(region);
      const current = stateRef.current;
      if (!isCaseViewData(current.model)) return;
      const { testcase } = current.model;
      const overview = `${testcase.title} (${String(testcase.topology.clients.length)} clients, ${String(testcase.steps.length)} steps)`;
      const text = formatFocusContext({
        appName: APP_NAME,
        bundleCid: current.meta.bundle.cid,
        revision: 0,
        region,
        fallbackOverview: overview,
      });
      void runtime
        .scheduleModelContext({ content: [{ type: "text", text }] })
        .catch(() => {});
    },
    [runtime],
  );

  const validModel = isCaseViewData(state.model) ? state.model : null;

  return (
    <div className="mcp-case-shell" data-theme={theme}>
      <div className="focus-bar" role="region" aria-label="只读查看状态">
        <span className="focus-badge">只读查看模式</span>
        {selectedRegion ? (
          <span className="focus-selection">
            已聚焦：{selectedRegion.label}
            <button
              type="button"
              className="focus-clear"
              onClick={() => {
                handleSelectRegion(null);
              }}
            >
              取消选中
            </button>
          </span>
        ) : (
          <span className="focus-hint">
            点击拓扑、步骤或断言区域，向对话同步当前关注上下文。
          </span>
        )}
      </div>
      {!validModel ? (
        <p className="mcp-error" role="alert">
          无法解析测试用例快照。
        </p>
      ) : (
        <CaseViewer
          testcase={validModel.testcase}
          assertionSource={validModel.assertionSource}
          readOnlyBanner="只读查看模式"
          selectedRegionId={selectedRegion?.id ?? null}
          onSelectRegion={handleSelectRegion}
        />
      )}
    </div>
  );
}

export const mountCaseView: ViewerViewMount<CaseViewData, HTMLElement> = (
  container,
  runtime,
) => {
  const root = createRoot(container);
  root.render(createElement(McpCaseApp, { runtime }));
  return () => {
    root.unmount();
  };
};

export interface MountMcpCaseViewOptions {
  readonly boot?: typeof bootViewerView;
  readonly window?: BootViewerViewOptions<CaseViewData, HTMLElement>["window"];
  readonly document?: BootViewerViewOptions<
    CaseViewData,
    HTMLElement
  >["document"];
  readonly targetOrigin?: string;
  readonly requestTimeoutMs?: number;
  readonly debounceMs?: number;
  readonly fallbackPollIntervalMs?: number;
}

export async function mountMcpCaseView(
  container: HTMLElement,
  options: MountMcpCaseViewOptions = {},
): Promise<{ dispose(): void }> {
  const boot = options.boot ?? bootViewerView;
  try {
    return await boot<CaseViewData, HTMLElement>({
      appInfo: { name: APP_NAME, version: APP_VERSION },
      container,
      mount: mountCaseView,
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
      reason instanceof Error ? reason.message : "MCP App 视图初始化失败。",
    );
    throw reason;
  }
}

if (typeof document !== "undefined") {
  const host = document.getElementById("ipab-mcp-viewer");
  if (host) {
    void mountMcpCaseView(host).catch(() => {});
  }
}
