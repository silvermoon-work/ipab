import { createElement, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  connectMcpAppView,
  type McpAppViewClient,
} from "@ipab/mcp-apps-sdk/view";
import { ConsoleApp } from "../shared/ConsoleApp.js";
import type {
  CloseOperationResponse,
  ClosePreviewResponse,
  ConnectionsResponse,
  ConsoleClientPort,
  ConsoleFsListResponse,
  ConsoleFsSearchResponse,
  ConsoleFsStatResponse,
  ConsoleProfileResponse,
  DiagnosticsResponse,
  InitialConsoleBootstrap,
  LogPageResponse,
  OverviewResponse,
  RefreshResponse,
  RunsResponse,
  SessionDetailResponse,
  StorageResponse,
  SwarmsResponse,
} from "../shared/model.js";

function extractStructured<T>(result: unknown): T {
  if (!result || typeof result !== "object") {
    throw new Error("Invalid MCP tool result.");
  }
  const obj = result as {
    isError?: boolean;
    structuredContent?: unknown;
    content?: Array<{ type?: string; text?: string }>;
  };
  if (obj.isError) {
    const msg = obj.content?.find((c) => typeof c.text === "string")?.text;
    throw new Error(msg || "Console tool returned an error.");
  }
  if (!obj.structuredContent || typeof obj.structuredContent !== "object") {
    throw new Error("Console tool response missing structuredContent.");
  }
  return obj.structuredContent as T;
}

export function createMcpConsoleClient(
  callTool: (name: string, args: Record<string, unknown>) => Promise<unknown>,
): ConsoleClientPort {
  return {
    overview: async () =>
      extractStructured<OverviewResponse>(
        await callTool("console_overview", {}),
      ),
    swarms: async () =>
      extractStructured<SwarmsResponse>(await callTool("console_swarms", {})),
    profile: async () =>
      extractStructured<ConsoleProfileResponse>(
        await callTool("console_profile", {}),
      ),
    fsLs: async (input) =>
      extractStructured<ConsoleFsListResponse>(
        await callTool("console_fs_ls", { ...input }),
      ),
    fsStat: async (input) =>
      extractStructured<ConsoleFsStatResponse>(
        await callTool("console_fs_stat", { ...input }),
      ),
    fsSearch: async (input) =>
      extractStructured<ConsoleFsSearchResponse>(
        await callTool("console_fs_search", { ...input }),
      ),
    runs: async (input) =>
      extractStructured<RunsResponse>(
        await callTool("console_runs", { ...input }),
      ),
    session: async (sessionId) =>
      extractStructured<SessionDetailResponse>(
        await callTool("console_session", { sessionId }),
      ),
    connections: async (input = {}) =>
      extractStructured<ConnectionsResponse>(
        await callTool("console_connections", { ...input }),
      ),
    storage: async (input = {}) =>
      extractStructured<StorageResponse>(
        await callTool("console_storage", { ...input }),
      ),
    diagnostics: async (input = {}) =>
      extractStructured<DiagnosticsResponse>(
        await callTool("console_diagnostics", { ...input }),
      ),
    log: async (input) =>
      extractStructured<LogPageResponse>(
        await callTool("console_log", { ...input }),
      ),
    refresh: async (input = {}) =>
      extractStructured<RefreshResponse>(
        await callTool("console_refresh", { ...input }),
      ),
    closePreview: async (input) =>
      extractStructured<ClosePreviewResponse>(
        await callTool("console_close_preview", { ...input }),
      ),
    closeCommit: async (input) =>
      extractStructured<CloseOperationResponse>(
        await callTool("console_close_commit", { ...input }),
      ),
    closeStatus: async (operationId) =>
      extractStructured<{ readonly operation: CloseOperationResponse }>(
        await callTool("console_close_status", { operationId }),
      ),
  };
}

export function McpConsoleRoot() {
  const [client, setClient] = useState<ConsoleClientPort>();
  const [bootstrap, setBootstrap] = useState<InitialConsoleBootstrap>({
    config: {
      schemaVersion: 1,
      title: "IPAB System Console",
      defaultTab: "files",
    },
    overview: null,
    error: null,
  });

  useEffect(() => {
    const lifetime = new AbortController();
    const isAborted = () => lifetime.signal.aborted;
    let connected: McpAppViewClient | undefined;
    const applyTheme = (theme: unknown) => {
      if (theme === "dark" || theme === "light") {
        document.documentElement.dataset.theme = theme;
      }
    };
    void connectMcpAppView({
      appInfo: { name: "ipab-system-console", version: "0.0.0" },
      onHostContextChanged(context) {
        applyTheme(context.theme);
      },
      onTeardown() {
        // Teardown only disconnects UI view; never closes target sessions.
        lifetime.abort();
        connected?.close();
      },
    })
      .then(async (viewClient) => {
        if (isAborted()) {
          viewClient.close();
          return;
        }
        connected = viewClient;
        applyTheme(viewClient.hostContext.theme);
        const port = createMcpConsoleClient((name, args) =>
          viewClient.callTool(name, args),
        );
        const initialOverview = await port.overview();
        if (isAborted()) return;
        setBootstrap((prev) => ({
          ...prev,
          overview: initialOverview,
          error: null,
        }));
        setClient(port);
      })
      .catch((cause: unknown) => {
        if (isAborted()) return;
        setBootstrap((prev) => ({
          ...prev,
          error: cause instanceof Error ? cause.message : String(cause),
        }));
      });
    return () => {
      lifetime.abort();
      connected?.close();
    };
  }, []);

  return createElement(ConsoleApp, {
    initial: bootstrap,
    ...(client ? { client } : {}),
  });
}

if (typeof document !== "undefined") {
  const container = document.getElementById("console");
  if (container) {
    createRoot(container).render(createElement(McpConsoleRoot));
  }
}
