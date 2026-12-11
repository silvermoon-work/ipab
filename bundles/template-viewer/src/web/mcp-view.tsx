import { createElement, useCallback, useEffect, useRef, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  connectMcpAppView,
  type ConnectMcpAppViewOptions,
  type McpAppHostContext,
  type McpAppViewClient,
} from "@ipab/open-sdk/mcp-apps/view";
import {
  isTemplateBundleViewData,
  type TemplateBundleViewData,
} from "../shared/model.js";
import { viewer } from "../shared/viewer.js";

const APP_NAME = "ipab-template-viewer";
const APP_VERSION = "0.0.0";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function extractTemplateData(
  payload: unknown,
): TemplateBundleViewData | null {
  if (!isRecord(payload)) return null;
  const source = isRecord(payload["structuredContent"])
    ? payload["structuredContent"]
    : payload;
  if (isTemplateBundleViewData(source["model"])) {
    return source["model"];
  }
  if (isTemplateBundleViewData(source)) {
    return source;
  }
  return null;
}

export interface McpTemplateAppProps {
  readonly connect?: (
    options: ConnectMcpAppViewOptions,
  ) => Promise<McpAppViewClient>;
  readonly window?: ConnectMcpAppViewOptions["window"];
  readonly document?: ConnectMcpAppViewOptions["document"];
}

export function McpTemplateApp({
  connect = connectMcpAppView,
  window: win,
  document: doc,
}: McpTemplateAppProps) {
  const [data, setData] = useState<TemplateBundleViewData | null>(null);
  const [theme, setTheme] = useState<string>("light");
  const [error, setError] = useState<string>("");
  const dataRef = useRef<TemplateBundleViewData | null>(null);

  const applyData = useCallback((next: TemplateBundleViewData) => {
    dataRef.current = next;
    setData(next);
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
        const parsed = extractTemplateData(params);
        if (parsed) applyData(parsed);
      },
      onHostContextChanged(context) {
        applyTheme(context);
      },
    })
      .then(async (client) => {
        if (disposed) {
          client.close();
          return;
        }
        activeClient = client;
        applyTheme(client.hostContext);
        if (!dataRef.current) {
          const result = await client.callTool("session_state", {});
          const parsed = extractTemplateData(result);
          if (parsed) {
            applyData(parsed);
          } else {
            setError("Invalid template viewer payload.");
          }
        }
      })
      .catch((reason: unknown) => {
        setError(
          reason instanceof Error
            ? reason.message
            : "Template viewer startup failed.",
        );
      });

    return () => {
      disposed = true;
      activeClient?.close();
    };
  }, [applyData, connect, doc, win]);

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

export function mountMcpTemplateView(
  container: HTMLElement,
  props: McpTemplateAppProps = {},
): Root {
  const root = createRoot(container);
  root.render(createElement(McpTemplateApp, props));
  return root;
}

if (typeof document !== "undefined") {
  const host = document.getElementById("ipab-mcp-viewer");
  if (host) {
    mountMcpTemplateView(host);
  }
}
