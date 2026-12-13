import { createElement, useCallback, useEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  connectMcpAppView,
  type ConnectMcpAppViewOptions,
  type McpAppHostContext,
  type McpAppViewClient,
} from "@ipab/open-sdk/mcp-apps/view";
import {
  formatFocusContext,
  type CaseFocusRegion,
  type CaseViewData,
} from "../shared/model.js";
import { CaseViewer } from "../shared/viewer.js";

const APP_NAME = "ipab-testcase-viewer";
const APP_VERSION = "0.0.0";

interface CaseSessionSnapshot {
  readonly data: CaseViewData;
  readonly bundleCid: string;
  readonly revision: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isCaseViewData(value: unknown): value is CaseViewData {
  if (!isRecord(value)) return false;
  return (
    isRecord(value["testcase"]) && typeof value["assertionSource"] === "string"
  );
}

export function extractCaseSnapshot(
  payload: unknown,
): CaseSessionSnapshot | null {
  if (!isRecord(payload)) return null;
  const source = isRecord(payload["structuredContent"])
    ? payload["structuredContent"]
    : payload;
  if (isCaseViewData(source["model"])) {
    const meta = isRecord(source["meta"]) ? source["meta"] : undefined;
    const metaBundle = isRecord(meta?.["bundle"]) ? meta["bundle"] : undefined;
    const bundle = isRecord(source["bundle"]) ? source["bundle"] : undefined;
    const bundleCid =
      typeof metaBundle?.["cid"] === "string"
        ? metaBundle["cid"]
        : typeof meta?.["confirmedCid"] === "string"
          ? meta["confirmedCid"]
          : typeof bundle?.["cid"] === "string"
            ? bundle["cid"]
            : "";
    const revision =
      typeof meta?.["revision"] === "number"
        ? meta["revision"]
        : typeof source["revision"] === "number"
          ? source["revision"]
          : 0;
    return {
      data: source["model"],
      bundleCid,
      revision,
    };
  }
  if (isCaseViewData(source)) {
    return {
      data: {
        testcase: source.testcase,
        assertionSource: source.assertionSource,
      },
      bundleCid:
        typeof source["bundleCid"] === "string" ? source["bundleCid"] : "",
      revision: typeof source["revision"] === "number" ? source["revision"] : 0,
    };
  }
  return null;
}

export interface McpCaseAppProps {
  readonly connect?: (
    options: ConnectMcpAppViewOptions,
  ) => Promise<McpAppViewClient>;
  readonly window?: ConnectMcpAppViewOptions["window"];
  readonly document?: ConnectMcpAppViewOptions["document"];
}

export function McpCaseApp({
  connect = connectMcpAppView,
  window: win,
  document: doc,
}: McpCaseAppProps) {
  const [snapshot, setSnapshot] = useState<CaseSessionSnapshot | null>(null);
  const [selectedRegion, setSelectedRegion] = useState<CaseFocusRegion | null>(
    null,
  );
  const [theme, setTheme] = useState<string>("light");
  const [error, setError] = useState<string>("");
  const clientRef = useRef<McpAppViewClient | null>(null);
  const snapshotRef = useRef<CaseSessionSnapshot | null>(null);

  const applySnapshot = useCallback((next: CaseSessionSnapshot) => {
    snapshotRef.current = next;
    setSnapshot(next);
    setError("");
  }, []);

  useEffect(() => {
    let disposed = false;
    let activeClient: McpAppViewClient | null = null;

    const applyTheme = (context: McpAppHostContext) => {
      if (typeof context.theme === "string" && context.theme.length > 0) {
        setTheme(context.theme);
      }
    };

    void connect({
      appInfo: { name: APP_NAME, version: APP_VERSION },
      ...(win ? { window: win } : {}),
      ...(doc ? { document: doc } : {}),
      onToolResult(params) {
        const parsed = extractCaseSnapshot(params);
        if (parsed) applySnapshot(parsed);
      },
      onHostContextChanged(context) {
        applyTheme(context);
      },
      onTeardown() {
        clientRef.current = null;
      },
    })
      .then(async (client) => {
        if (disposed) {
          client.close();
          return;
        }
        activeClient = client;
        clientRef.current = client;
        applyTheme(client.hostContext);
        if (!snapshotRef.current) {
          const result = await client.callTool("session_state", {});
          const parsed = extractCaseSnapshot(result);
          if (parsed) {
            applySnapshot(parsed);
          } else {
            setError("无法解析测试用例快照。");
          }
        }
      })
      .catch((reason: unknown) => {
        setError(
          reason instanceof Error ? reason.message : "MCP App 视图初始化失败。",
        );
      });

    return () => {
      disposed = true;
      clientRef.current = null;
      activeClient?.close();
    };
  }, [applySnapshot, connect, doc, win]);

  const handleSelectRegion = useCallback((region: CaseFocusRegion | null) => {
    setSelectedRegion(region);
    const client = clientRef.current;
    const current = snapshotRef.current;
    if (!client || client.closed || !current) return;
    const { testcase } = current.data;
    const overview = `${testcase.title} (${String(testcase.topology.clients.length)} clients, ${String(testcase.steps.length)} steps)`;
    const text = formatFocusContext({
      appName: APP_NAME,
      bundleCid: current.bundleCid,
      revision: current.revision,
      region,
      fallbackOverview: overview,
    });
    void client
      .scheduleModelContext({ content: [{ type: "text", text }] })
      .catch(() => {});
  }, []);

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
      {error && (
        <p className="mcp-error" role="alert">
          {error}
        </p>
      )}
      {snapshot ? (
        <CaseViewer
          testcase={snapshot.data.testcase}
          assertionSource={snapshot.data.assertionSource}
          readOnlyBanner="只读查看模式"
          selectedRegionId={selectedRegion?.id ?? null}
          onSelectRegion={handleSelectRegion}
        />
      ) : (
        !error && (
          <p className="mcp-loading" role="status">
            正在加载测试用例…
          </p>
        )
      )}
    </div>
  );
}

export function mountMcpCaseView(
  container: HTMLElement,
  props: McpCaseAppProps = {},
): Root {
  const root = createRoot(container);
  root.render(createElement(McpCaseApp, props));
  return root;
}

if (typeof document !== "undefined") {
  const host = document.getElementById("ipab-mcp-viewer");
  if (host) {
    mountMcpCaseView(host);
  }
}
