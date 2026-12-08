import { createElement } from "react";
import { hydrateRoot } from "react-dom/client";
import type { JsonValue } from "@ipab/web-app-sdk";
import { connectWebApp } from "@ipab/web-app-sdk/browser";
import { ConsoleApp } from "../shared/ConsoleApp.js";
import type {
  CloseOperationResponse,
  ClosePreviewResponse,
  ConnectionsResponse,
  ConsoleClientPort,
  DiagnosticsResponse,
  InitialConsoleBootstrap,
  LogPageResponse,
  OverviewResponse,
  RefreshResponse,
  RunsResponse,
  SessionDetailResponse,
  StorageResponse,
} from "../shared/model.js";
import "./style.css";

export function createWebConsoleClient(
  request: (
    method: string,
    input: unknown,
    options?: { signal?: AbortSignal },
  ) => Promise<unknown>,
): ConsoleClientPort {
  const call = <T>(
    method: string,
    input: unknown,
    signal?: AbortSignal,
  ): Promise<T> =>
    request(method, input, signal ? { signal } : {}) as Promise<T>;
  return {
    overview: (signal) => call<OverviewResponse>("overview", {}, signal),
    runs: (input, signal) => call<RunsResponse>("runs", input, signal),
    session: (sessionId, signal) =>
      call<SessionDetailResponse>("session", { sessionId }, signal),
    connections: (input = {}, signal) =>
      call<ConnectionsResponse>("connections", input, signal),
    storage: (input = {}, signal) =>
      call<StorageResponse>("storage", input, signal),
    diagnostics: (input = {}, signal) =>
      call<DiagnosticsResponse>("diagnostics", input, signal),
    log: (input, signal) => call<LogPageResponse>("log", input, signal),
    refresh: (input = {}, signal) =>
      call<RefreshResponse>("refresh", input, signal),
    closePreview: (input, signal) =>
      call<ClosePreviewResponse>("closePreview", input, signal),
    closeCommit: (input, signal) =>
      call<CloseOperationResponse>("closeCommit", input, signal),
    closeStatus: (operationId, signal) =>
      call<{ readonly operation: CloseOperationResponse }>(
        "closeStatus",
        { operationId },
        signal,
      ),
  };
}

if (typeof document !== "undefined") {
  void (async () => {
    const root = document.getElementById("console");
    const stateEl = document.getElementById("console-state");
    if (!root || !stateEl) return;
    const initial = JSON.parse(
      stateEl.textContent || "{}",
    ) as InitialConsoleBootstrap;
    const connection = await connectWebApp();
    const client = createWebConsoleClient((method, input, options) =>
      connection.request(method, input as JsonValue, options),
    );
    const app = hydrateRoot(
      root,
      createElement(ConsoleApp, { initial, client }),
      { onRecoverableError: console.error },
    );
    window.addEventListener(
      "pagehide",
      () => {
        app.unmount();
        connection.close();
      },
      { once: true },
    );
  })().catch((cause: unknown) => {
    console.error(cause);
    const alert = document.createElement("p");
    alert.setAttribute("role", "alert");
    alert.textContent =
      cause instanceof Error ? cause.message : "System Console startup failed.";
    document.body.append(alert);
  });
}
