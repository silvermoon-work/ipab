import { createElement, useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  connectMcpAppView,
  type EmbedDetachResult,
  type EmbedEventsResponse,
  type EmbedRpcResponse,
  type EmbedSessionHandle,
  type EmbedTheme,
  type McpAppViewClient,
} from "@ipab/mcp-apps-sdk/view";
import { ConsoleApp } from "../shared/ConsoleApp.js";
import {
  ConsoleToolError,
  type CloseOperationResponse,
  type ClosePreviewResponse,
  type ConnectionsResponse,
  type ConsoleClientPort,
  type ConsoleFsListResponse,
  type ConsoleFsSearchResponse,
  type ConsoleFsStatResponse,
  type ConsoleProfileResponse,
  type DiagnosticsResponse,
  type InitialConsoleBootstrap,
  type LogPageResponse,
  type OverviewResponse,
  type RefreshResponse,
  type RunsResponse,
  type SessionDetailResponse,
  type SessionNoteHistoryResponse,
  type SetSessionNoteResult,
  type StorageResponse,
  type SwarmsResponse,
} from "../shared/model.js";

function extractToolErrorMeta(
  structured: unknown,
  textMessage: string | undefined,
): {
  readonly code?: string;
  readonly message: string;
  readonly details?: Record<string, unknown>;
} {
  let code: string | undefined;
  let message = textMessage ?? "Console tool returned an error.";
  let details: Record<string, unknown> | undefined;

  if (
    structured &&
    typeof structured === "object" &&
    !Array.isArray(structured)
  ) {
    const rec = structured as Record<string, unknown>;
    const nested =
      rec["error"] &&
      typeof rec["error"] === "object" &&
      !Array.isArray(rec["error"])
        ? (rec["error"] as Record<string, unknown>)
        : null;
    const rawCode = rec["code"] ?? nested?.["code"];
    if (typeof rawCode === "string" && rawCode.trim().length > 0) {
      code = rawCode.trim();
    }
    const rawMsg = rec["message"] ?? nested?.["message"];
    if (typeof rawMsg === "string" && rawMsg.trim().length > 0) {
      message = rawMsg.trim();
    }
    const rawDetails = rec["details"] ?? nested?.["details"];
    if (
      rawDetails &&
      typeof rawDetails === "object" &&
      !Array.isArray(rawDetails)
    ) {
      details = rawDetails as Record<string, unknown>;
    }
  }

  if (!code && textMessage) {
    const match = /^([A-Z][A-Z0-9_]+):\s*(.*)$/.exec(textMessage);
    if (match?.[1]) {
      code = match[1];
    }
  }

  return {
    ...(code !== undefined ? { code } : {}),
    message,
    ...(details !== undefined ? { details } : {}),
  };
}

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
    const meta = extractToolErrorMeta(obj.structuredContent, msg);
    if (meta.code !== undefined || meta.details !== undefined) {
      throw new ConsoleToolError(meta.message, {
        ...(meta.code !== undefined ? { code: meta.code } : {}),
        ...(meta.details !== undefined ? { details: meta.details } : {}),
      });
    }
    throw new Error(meta.message);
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
    setSessionNote: async (input) =>
      extractStructured<SetSessionNoteResult>(
        await callTool("console_session_note_set", { ...input }),
      ),
    sessionNoteHistory: async (input) =>
      extractStructured<SessionNoteHistoryResponse>(
        await callTool("console_session_note_history", { ...input }),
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
    embedOpen: async (request) =>
      extractStructured<EmbedSessionHandle>(
        await callTool("console_embed_open", { ...request }),
      ),
    embedDetach: async (request) =>
      extractStructured<EmbedDetachResult>(
        await callTool("console_embed_detach", { ...request }),
      ),
    embedRpc: async (request) =>
      extractStructured<EmbedRpcResponse>(
        await callTool("console_embed_rpc", { ...request }),
      ),
    embedEvents: async (request) =>
      extractStructured<EmbedEventsResponse>(
        await callTool("console_embed_events", { ...request }),
      ),
  };
}

export function McpConsoleRoot() {
  const [client, setClient] = useState<ConsoleClientPort>();
  const [theme, setTheme] = useState<EmbedTheme>("system");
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
    const applyTheme = (nextTheme: unknown) => {
      if (nextTheme === "dark" || nextTheme === "light") {
        document.documentElement.dataset.theme = nextTheme;
        setTheme(nextTheme);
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
    theme,
    ...(client ? { client } : {}),
  });
}

if (typeof document !== "undefined") {
  const container = document.getElementById("console");
  if (container) {
    createRoot(container).render(createElement(McpConsoleRoot));
  }
}
