import { createElement, useCallback, useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import {
  connectMcpAppView,
  type McpAppViewClient,
} from "@ipab/mcp-apps-sdk/view";
import { Explorer } from "../shared/Explorer.js";
import {
  parseSnapshot,
  record,
  text,
  type Actions,
  type ExplorerFocus,
  type Snapshot,
} from "../shared/model.js";
import { explorerActions } from "./actions.js";
import { formatExplorerFocusContext } from "./focus-context.js";

function snapshotFrom(result: unknown): Snapshot {
  const data = record(record(result).structuredContent);
  return parseSnapshot(data.snapshot);
}
export function McpExplorer() {
  const [snapshot, setSnapshot] = useState<Snapshot>();
  const [actions, setActions] = useState<Actions>();
  const [error, setError] = useState("");
  const active = useRef(new Set<AbortController>());
  const clientRef = useRef<McpAppViewClient | undefined>(undefined);
  const latestFocusRef = useRef<ExplorerFocus | undefined>(undefined);
  const lastSentFocusKeyRef = useRef<string | null>(null);
  const hasSyncedFocusRef = useRef(false);

  const syncFocus = useCallback((focus: ExplorerFocus) => {
    latestFocusRef.current = focus;
    const activeClient = clientRef.current;
    if (!activeClient || activeClient.closed) return;
    const params = formatExplorerFocusContext(focus);
    const key = JSON.stringify(params);
    if (key === lastSentFocusKeyRef.current) return;
    lastSentFocusKeyRef.current = key;
    hasSyncedFocusRef.current = true;
    void activeClient.scheduleModelContext(params).catch(() => {
      // Ignore teardown or host rejection for optional focus updates.
    });
  }, []);

  useEffect(() => {
    const lifetime = new AbortController();
    let client: McpAppViewClient | undefined;
    const applyTheme = (theme: unknown) => {
      if (theme === "dark" || theme === "light")
        document.documentElement.dataset.theme = theme;
    };
    void connectMcpAppView({
      appInfo: { name: "ipab-swarm-explorer", version: "0.0.0" },
      onToolResult(result) {
        const content = record(result).structuredContent;
        if (content && record(content).snapshot) {
          try {
            if (!lifetime.signal.aborted) setSnapshot(snapshotFrom(result));
          } catch (cause) {
            if (!lifetime.signal.aborted)
              setError(
                cause instanceof Error
                  ? cause.message
                  : "Invalid Explorer snapshot",
              );
          }
        }
      },
      onHostContextChanged(context) {
        applyTheme(context.theme);
      },
      onTeardown() {
        lifetime.abort();
        clientRef.current = undefined;
        hasSyncedFocusRef.current = false;
        lastSentFocusKeyRef.current = null;
        for (const controller of active.current) controller.abort();
        client?.close();
      },
    })
      .then(async (connected) => {
        if (lifetime.signal.aborted) {
          connected.close();
          return;
        }
        client = connected;
        clientRef.current = connected;
        applyTheme(connected.hostContext.theme);
        if (latestFocusRef.current) {
          syncFocus(latestFocusRef.current);
        }
        const initial = snapshotFrom(
          await connected.callTool("show_explorer", {}),
        );
        lifetime.signal.throwIfAborted();
        setSnapshot(initial);
        const request = explorerActions(async (method, input, signal) => {
          signal.throwIfAborted();
          const requestId = crypto.randomUUID();
          const controller = new AbortController();
          active.current.add(controller);
          let cancelled = false;
          const cancel = () => {
            if (cancelled) return;
            cancelled = true;
            controller.abort();
            void connected
              .callTool("explorer_cancel", { requestId })
              .catch((cause: unknown) => {
                if (!lifetime.signal.aborted)
                  setError(
                    cause instanceof Error
                      ? cause.message
                      : "Request cancellation could not be confirmed",
                  );
              });
          };
          signal.addEventListener("abort", cancel, { once: true });
          controller.signal.addEventListener("abort", cancel, { once: true });
          try {
            const result = await connected.callTool("explorer_action", {
              method,
              input,
              requestId,
            });
            signal.throwIfAborted();
            controller.signal.throwIfAborted();
            if (result.isError) {
              const content = result.content;
              const message = Array.isArray(content)
                ? content
                    .map((item: unknown) => text(record(item).text))
                    .join("\n")
                : "Explorer action failed";
              throw new Error(message || "Explorer action failed");
            }
            return record(result.structuredContent).result;
          } finally {
            signal.removeEventListener("abort", cancel);
            controller.signal.removeEventListener("abort", cancel);
            active.current.delete(controller);
          }
        });
        setActions(request);
      })
      .catch((cause: unknown) => {
        if (!lifetime.signal.aborted)
          setError(
            cause instanceof Error
              ? cause.message
              : "MCP Explorer connection failed",
          );
      });
    const controllers = active.current;
    return () => {
      lifetime.abort();
      for (const controller of controllers) controller.abort();
      const activeClient = clientRef.current ?? client;
      clientRef.current = undefined;
      if (activeClient && !activeClient.closed && hasSyncedFocusRef.current) {
        hasSyncedFocusRef.current = false;
        lastSentFocusKeyRef.current = null;
        void activeClient.updateModelContext(null).catch(() => {
          // Ignore teardown or host rejection while clearing focus context.
        });
      }
      activeClient?.close();
    };
  }, [syncFocus]);
  return (
    <>
      {error && (
        <p role="alert" className="error">
          {error}
        </p>
      )}
      {snapshot ? (
        <Explorer
          initialSnapshot={snapshot}
          {...(actions ? { actions } : {})}
          onFocusChange={syncFocus}
        />
      ) : (
        <p role="status">Connecting to the shared Explorer session...</p>
      )}
    </>
  );
}
const root = document.getElementById("explorer");
if (!root) throw new Error("Missing MCP Explorer root");
createRoot(root).render(createElement(McpExplorer));
