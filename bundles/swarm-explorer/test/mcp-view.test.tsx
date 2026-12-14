// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import type * as ReactDom from "react-dom/client";
import {
  connectMcpAppView,
  type McpAppToolCallResult,
  type McpAppViewClient,
} from "@ipab/mcp-apps-sdk/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Explorer } from "../src/shared/Explorer.js";
import type { Actions, ExplorerFocus } from "../src/shared/model.js";
import { cid, other, snapshot } from "./data.js";

vi.mock("@ipab/mcp-apps-sdk/view", () => ({ connectMcpAppView: vi.fn() }));
vi.mock("react-dom/client", async (original) => {
  const actual = await original<typeof ReactDom>();
  return { ...actual, createRoot: vi.fn(actual.createRoot) };
});
vi.mock("../src/shared/Explorer.js", () => ({
  Explorer: vi.fn(() => createElement("p", null, "Explorer ready")),
}));
const callTool = vi.fn<McpAppViewClient["callTool"]>();
const updateModelContext = vi.fn<McpAppViewClient["updateModelContext"]>();
const scheduleModelContext = vi.fn<McpAppViewClient["scheduleModelContext"]>();
const close = vi.fn();
let client: McpAppViewClient;
let clientClosed = false;
beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  document.body.innerHTML = '<div id="explorer"></div>';
  callTool.mockResolvedValue({ content: [], structuredContent: { snapshot } });
  updateModelContext.mockResolvedValue(undefined);
  scheduleModelContext.mockResolvedValue(undefined);
  clientClosed = false;
  client = {
    hostContext: { theme: "dark" },
    hostCapabilities: {},
    get closed() {
      return clientClosed;
    },
    callTool,
    readResource: vi.fn(),
    close: () => {
      clientClosed = true;
      close();
    },
    updateModelContext,
    scheduleModelContext,
    sendMessage: vi.fn(),
    notifySizeChanged: vi.fn(),
    startPolling: vi.fn(),
  };
  vi.mocked(connectMcpAppView).mockResolvedValue(client);
});
async function update(callback: () => void) {
  await act(async () => {
    callback();
    await Promise.resolve();
  });
}
afterEach(async () => {
  await update(() => {
    for (const result of vi.mocked(createRoot).mock.results)
      if (result.type === "return") result.value.unmount();
  });
  document.body.replaceChildren();
  vi.unstubAllGlobals();
});
async function start() {
  await act(async () => {
    await import("../src/web/mcp-view.js");
  });
}
function actions(): Actions {
  const props = vi.mocked(Explorer).mock.lastCall?.[0];
  if (!props?.actions) throw new Error("Missing MCP actions");
  return props.actions;
}
describe("MCP Explorer viewport", { tags: ["mock"] }, () => {
  it("uses the SDK connection and routes every action while synchronizing tool results", async () => {
    await start();
    expect(callTool).toHaveBeenCalledWith("show_explorer", {});
    expect(document.documentElement.dataset.theme).toBe("dark");
    const api = actions();
    const signal = new AbortController().signal;
    const inspection = {
      cid,
      targetCid: cid,
      title: "",
      entry: "entry.json",
      contentType: "application/json",
      schemaCid: cid,
    };
    callTool.mockResolvedValueOnce({
      content: [],
      structuredContent: { result: inspection },
    });
    expect((await api.inspect("notes/field", signal)).cid).toBe(cid);
    expect(callTool).toHaveBeenLastCalledWith(
      "explorer_action",
      expect.objectContaining({ method: "inspect", input: "notes/field" }),
    );
    expect(typeof callTool.mock.lastCall?.[1]?.requestId).toBe("string");
    callTool.mockResolvedValueOnce({
      content: [],
      structuredContent: { result: { stateCid: other, owner: "owner" } },
    });
    expect((await api.check(signal)).stateCid).toBe(other);
    callTool.mockResolvedValueOnce({
      content: [],
      structuredContent: { result: JSON.stringify(snapshot) },
    });
    expect((await api.state!(signal)).cid).toBe(cid);
    callTool.mockResolvedValueOnce({
      content: [],
      structuredContent: { result: JSON.stringify(snapshot) },
    });
    expect((await api.view(cid, signal)).cid).toBe(cid);
    callTool.mockResolvedValueOnce({
      content: [],
      structuredContent: { result: { cid, path: "", entries: [] } },
    });
    expect((await api.list!("", signal)).entries).toEqual([]);
    callTool.mockResolvedValueOnce({
      content: [],
      structuredContent: { result: "{}" },
    });
    expect(await api.hub!({ operation: "state" }, signal)).toBe("{}");
    const callbacks = vi.mocked(connectMcpAppView).mock.lastCall![0];
    await update(() => {
      callbacks.onHostContextChanged!({ theme: "light" });
      callbacks.onHostContextChanged!({});
      callbacks.onToolResult!({});
      callbacks.onToolResult!({
        content: [],
        structuredContent: { snapshot: { ...snapshot, cid: other } },
      });
    });
    expect(vi.mocked(Explorer).mock.lastCall?.[0].initialSnapshot.cid).toBe(
      other,
    );
    await update(() => {
      callbacks.onToolResult!({ structuredContent: { snapshot: {} } });
    });
    expect(document.querySelector('[role="alert"]')?.textContent).toBeTruthy();
  });
  it("cancels the request, not the Session, and surfaces action and cancellation errors", async () => {
    await start();
    const api = actions();
    const signal = new AbortController().signal;
    callTool.mockResolvedValueOnce({
      isError: true,
      content: [{ type: "text", text: "Content is unavailable" }],
    });
    await expect(api.inspect("notes/field", signal)).rejects.toThrow(
      "Content is unavailable",
    );
    callTool.mockResolvedValueOnce({ content: [], isError: true });
    await expect(api.inspect("notes/field", signal)).rejects.toThrow(
      "Explorer action failed",
    );
    const aborted = AbortSignal.abort();
    await expect(api.inspect("notes/field", aborted)).rejects.toThrow();
    let finish!: (value: McpAppToolCallResult) => void;
    callTool.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const controller = new AbortController();
    const pending = api.hub!(
      { operation: "check", allowNetwork: true },
      controller.signal,
    );
    const cancelled = expect(pending).rejects.toThrow();
    callTool.mockRejectedValueOnce(new Error("Cancellation refused"));
    await act(async () => {
      controller.abort();
      finish({ content: [], structuredContent: { result: "{}" } });
      await cancelled;
    });
    expect(
      typeof callTool.mock.calls.find(
        ([name]) => name === "explorer_cancel",
      )?.[1]?.requestId,
    ).toBe("string");
    expect(document.querySelector('[role="alert"]')?.textContent).toContain(
      "Cancellation refused",
    );
    expect(close).not.toHaveBeenCalled();
    await update(() => {
      vi.mocked(connectMcpAppView).mock.lastCall![0].onTeardown!({});
    });
    expect(close).toHaveBeenCalled();
    expect(callTool.mock.calls.some(([name]) => name === "session_close")).toBe(
      false,
    );
  });
  it.each([
    { failure: new Error("Host unavailable"), message: "Host unavailable" },
    { failure: "offline", message: "MCP Explorer connection failed" },
  ])(
    "reports connection failures without rendering success-shaped fallback content: $message",
    async ({ failure, message }) => {
      vi.mocked(connectMcpAppView).mockRejectedValue(failure);
      await start();
      expect(document.querySelector('[role="alert"]')?.textContent).toBe(
        message,
      );
      expect(Explorer).not.toHaveBeenCalled();
    },
  );
  it("cancels work on viewport teardown and ignores late results without ending the Session", async () => {
    await start();
    let finish!: (value: McpAppToolCallResult) => void;
    callTool.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = actions().hub!(
      { operation: "sources" },
      new AbortController().signal,
    );
    const rejected = expect(pending).rejects.toThrow();
    const callbacks = vi.mocked(connectMcpAppView).mock.lastCall![0];
    await update(() => {
      callbacks.onTeardown!({});
    });
    await act(async () => {
      finish({ content: [], structuredContent: { result: "[]" } });
      await rejected;
      callbacks.onToolResult!({
        content: [],
        structuredContent: { snapshot: { ...snapshot, cid: other } },
      });
    });
    expect(vi.mocked(Explorer).mock.lastCall?.[0].initialSnapshot.cid).toBe(
      cid,
    );
    expect(
      callTool.mock.calls.some(([name]) => name === "explorer_cancel"),
    ).toBe(true);
    expect(callTool.mock.calls.some(([name]) => name === "session_close")).toBe(
      false,
    );
  });
  it("closes a late viewport connection without starting reads or closing its Session", async () => {
    let connect!: (client: McpAppViewClient) => void;
    vi.mocked(connectMcpAppView).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          connect = resolve;
        }),
    );
    await start();
    const result = vi.mocked(createRoot).mock.results[0]!;
    if (result.type !== "return") throw new Error("Viewport did not mount");
    await update(() => {
      result.value.unmount();
    });
    await update(() => {
      connect(client);
    });
    expect(close).toHaveBeenCalledOnce();
    expect(callTool).not.toHaveBeenCalled();
  });
  it("fails explicitly if the MCP view document is missing its mount point", async () => {
    document.body.replaceChildren();
    await expect(import("../src/web/mcp-view.js")).rejects.toThrow(
      "Missing MCP Explorer root",
    );
    expect(connectMcpAppView).not.toHaveBeenCalled();
  });

  it("synchronizes focus context with deduplication, rejection tolerance, and unmount cleanup", async () => {
    await start();
    const onFocusChange = vi.mocked(Explorer).mock.lastCall?.[0].onFocusChange;
    expect(onFocusChange).toBeTypeOf("function");

    const focusA: ExplorerFocus = {
      stateVersion: 7,
      rootCid: cid,
      directoryPath: "/",
      directoryCid: cid,
      selection: null,
    };
    await update(() => {
      onFocusChange!(focusA);
      onFocusChange!({ ...focusA });
    });
    expect(scheduleModelContext).toHaveBeenCalledTimes(1);
    const firstContext = scheduleModelContext.mock.lastCall?.[0];
    expect(firstContext?.content?.[0]?.type).toBe("text");
    expect(firstContext?.content?.[0]?.text).toContain("[IPAB Focus Context]");
    expect(firstContext?.structuredContent).toMatchObject({
      app: "ipab-swarm-explorer",
      directoryPath: "/",
      selection: null,
    });

    scheduleModelContext.mockRejectedValueOnce(new Error("Host rejected"));
    await update(() => {
      onFocusChange!({
        ...focusA,
        selection: {
          path: "notes/plan",
          name: "plan",
          kind: "bundle",
          cid: other,
        },
      });
    });
    expect(scheduleModelContext).toHaveBeenCalledTimes(2);
    expect(document.querySelector('[role="alert"]')).toBeNull();

    await update(() => {
      onFocusChange!({ ...focusA });
    });
    expect(scheduleModelContext).toHaveBeenCalledTimes(3);

    const rootResult = vi.mocked(createRoot).mock.results[0]!;
    if (rootResult.type !== "return") throw new Error("Viewport did not mount");
    await update(() => {
      rootResult.value.unmount();
    });
    expect(updateModelContext).toHaveBeenCalledWith(null);
    expect(close).toHaveBeenCalled();
  });

  it("does not send focus context updates after host teardown", async () => {
    await start();
    const onFocusChange = vi.mocked(Explorer).mock.lastCall?.[0].onFocusChange;
    await update(() => {
      onFocusChange!({
        stateVersion: 7,
        rootCid: cid,
        directoryPath: "/",
        directoryCid: cid,
        selection: null,
      });
    });
    expect(scheduleModelContext).toHaveBeenCalledTimes(1);

    const callbacks = vi.mocked(connectMcpAppView).mock.lastCall![0];
    await update(() => {
      clientClosed = true;
      callbacks.onTeardown!({});
    });
    await update(() => {
      onFocusChange!({
        stateVersion: 7,
        rootCid: cid,
        directoryPath: "/notes",
        directoryCid: other,
        selection: null,
      });
    });
    expect(scheduleModelContext).toHaveBeenCalledTimes(1);
    expect(updateModelContext).not.toHaveBeenCalled();
  });
});
