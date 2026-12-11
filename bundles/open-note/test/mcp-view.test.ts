// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  formatFocusContext,
  isSessionEndedError,
  mountMcpNoteView,
} from "../src/mcp-view.js";

interface RpcMessage {
  jsonrpc: "2.0";
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string };
}

function createHostHarness() {
  const sent: RpcMessage[] = [];
  const toolHandlers = new Map<
    string,
    (args: Record<string, unknown>) => unknown
  >();
  let contextUpdates: Array<Record<string, unknown>> = [];

  const postMessageSpy = vi.fn((message: unknown) => {
    const rpc = message as RpcMessage;
    sent.push(rpc);

    if (rpc.method === "ui/initialize" && rpc.id !== undefined) {
      const id = rpc.id;
      queueMicrotask(() => {
        dispatchFromHost({
          jsonrpc: "2.0",
          id,
          result: {
            protocolVersion: "2026-01-26",
            hostContext: { theme: "dark", displayMode: "inline" },
          },
        });
      });
      return;
    }

    if (rpc.method === "ui/update-model-context" && rpc.id !== undefined) {
      const id = rpc.id;
      contextUpdates.push(rpc.params ?? {});
      queueMicrotask(() => {
        dispatchFromHost({ jsonrpc: "2.0", id, result: {} });
      });
      return;
    }

    if (rpc.method === "tools/call" && rpc.id !== undefined) {
      const id = rpc.id;
      const rawName = rpc.params?.["name"];
      const name = typeof rawName === "string" ? rawName : "";
      const args = (rpc.params?.["arguments"] ?? {}) as Record<string, unknown>;
      const handler = toolHandlers.get(name);
      queueMicrotask(() => {
        if (!handler) {
          dispatchFromHost({
            jsonrpc: "2.0",
            id,
            error: { code: -32601, message: `Unknown tool: ${name}` },
          });
          return;
        }
        try {
          const result = handler(args);
          dispatchFromHost({ jsonrpc: "2.0", id, result });
        } catch (error) {
          dispatchFromHost({
            jsonrpc: "2.0",
            id,
            error: {
              code: -32000,
              message: error instanceof Error ? error.message : "Tool failed",
            },
          });
        }
      });
    }
  });

  const parentMock = { postMessage: postMessageSpy };
  Object.defineProperty(window, "parent", {
    configurable: true,
    value: parentMock,
  });

  function dispatchFromHost(payload: RpcMessage): void {
    window.dispatchEvent(
      new MessageEvent("message", {
        data: payload,
        source: parentMock as unknown as MessageEventSource,
      }),
    );
  }

  return {
    sent,
    postMessageSpy,
    toolHandlers,
    get contextUpdates() {
      return contextUpdates;
    },
    resetContextUpdates() {
      contextUpdates = [];
    },
    dispatchFromHost,
  };
}

async function flushMicrotasks(count = 8): Promise<void> {
  for (let i = 0; i < count; i++) {
    await Promise.resolve();
  }
}

describe("open-note MCP Apps view (TC-21)", { tags: ["unit"] }, () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.head.replaceChildren();
    document.body.replaceChildren();
    document.documentElement.removeAttribute("data-theme");
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("handles block selection resonance, polling refresh, conflict banner resolution, lifecycle, and teardown", async () => {
    const host = createHostHarness();
    const bundleCid =
      "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";

    let remoteState = {
      model: {
        title: "Spec Note",
        text: "# Intro\n\nFirst paragraph body.\n\nSecond paragraph body.",
      },
      revision: 1,
      readOnly: false,
      status: "open",
      bundle: { cid: bundleCid },
    };

    const updateCalls: Array<Record<string, unknown>> = [];
    let forceConflictOnce = false;

    host.toolHandlers.set("session_state", () => ({
      structuredContent: remoteState,
    }));
    host.toolHandlers.set("update_note", (args) => {
      updateCalls.push(args);
      if (forceConflictOnce && args["force"] !== true) {
        forceConflictOnce = false;
        return {
          structuredContent: {
            status: "conflict",
            model: remoteState.model,
            revision: remoteState.revision,
            expectedRevision: args["expectedRevision"],
          },
        };
      }
      remoteState = {
        ...remoteState,
        model: {
          title: String(args["title"]),
          text: String(args["text"]),
        },
        revision: remoteState.revision + 1,
      };
      return {
        structuredContent: {
          status: "updated",
          model: remoteState.model,
          revision: remoteState.revision,
        },
      };
    });
    host.toolHandlers.set("checkpoint", () => ({
      structuredContent: {
        bundleCid: "bafy-checkpoint-cid",
        revision: remoteState.revision,
      },
    }));
    host.toolHandlers.set("finish", () => ({
      structuredContent: { status: "finished", bundleCid: "bafy-final-cid" },
    }));

    const root = document.createElement("div");
    document.body.appendChild(root);

    const view = await mountMcpNoteView({
      root,
      document,
      window,
      pollIntervalMs: 1500,
      modelContextDebounceMs: 150,
    });

    expect(document.documentElement.getAttribute("data-theme")).toBe("dark");

    // Step 1: initial tool-result renders blocks and edit form immediately.
    host.dispatchFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: remoteState },
    });
    await flushMicrotasks();

    const titleEl = root.querySelector<HTMLInputElement>("#title")!;
    const textEl = root.querySelector<HTMLTextAreaElement>("#text")!;
    const revisionEl = root.querySelector<HTMLElement>("#revision")!;
    const conflictBannerEl =
      root.querySelector<HTMLElement>("#conflict-banner")!;

    expect(titleEl.value).toBe("Spec Note");
    expect(revisionEl.textContent).toBe("rev 1");
    const blockButtons =
      root.querySelectorAll<HTMLButtonElement>(".block-item");
    expect(blockButtons.length).toBeGreaterThanOrEqual(4);

    // Step 2: click a Markdown paragraph block -> 150ms debounce -> ui/update-model-context.
    const paraBtn = root.querySelector<HTMLButtonElement>(
      '.block-item[data-block-kind="paragraph"]',
    )!;
    paraBtn.click();
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();

    expect(host.contextUpdates).toHaveLength(1);
    const ctxText = (
      host.contextUpdates[0]!["content"] as Array<{ text: string }>
    )[0]!.text;
    expect(ctxText).toContain("[IPAB Focus Context]");
    expect(ctxText).toContain("app: ipab-open-note");
    expect(ctxText).toContain(`bundleCid: ${bundleCid}`);
    expect(ctxText).toContain("revision: 1");
    expect(ctxText).toContain("readOnly: false");
    expect(ctxText).toContain("selectionId: block-1");
    expect(ctxText).toContain("selectionKind: paragraph");
    expect(ctxText).toContain("selectionLabel:");
    expect(ctxText).toContain("excerpt:\nFirst paragraph body.");

    // Click same block again to deselect -> sends view-level context.
    root
      .querySelector<HTMLButtonElement>('.block-item[data-block-id="block-1"]')!
      .click();
    await vi.advanceTimersByTimeAsync(150);
    await flushMicrotasks();
    const deselectedText = (
      host.contextUpdates[1]!["content"] as Array<{ text: string }>
    )[0]!.text;
    expect(deselectedText).toContain("selectionId: none");
    expect(deselectedText).toContain("selectionKind: view");

    // Step 3: clean local state + 1500ms poll refreshes to revision 2.
    remoteState = {
      ...remoteState,
      model: {
        title: "Agent Updated",
        text: "# Agent\n\nNew content from agent.",
      },
      revision: 2,
    };
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();
    expect(titleEl.value).toBe("Agent Updated");
    expect(textEl.value).toBe("# Agent\n\nNew content from agent.");
    expect(revisionEl.textContent).toBe("rev 2");

    // Step 4A: local dirty edit + polling receives revision 3 -> preserves local draft & shows conflict banner.
    titleEl.value = "Local Draft";
    textEl.value = "Local unsaved paragraph.";
    root
      .querySelector<HTMLFormElement>("#note-form")!
      .dispatchEvent(new Event("input", { bubbles: true }));
    expect(view.draft.dirty).toBe(true);

    remoteState = {
      ...remoteState,
      model: { title: "Remote v3", text: "Remote v3 body." },
      revision: 3,
    };
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();

    expect(titleEl.value).toBe("Local Draft");
    expect(textEl.value).toBe("Local unsaved paragraph.");
    expect(conflictBannerEl.classList.contains("visible")).toBe(true);
    expect(conflictBannerEl.textContent).toContain("rev 3");

    // Step 5B: click "放弃本地并重新加载" -> syncs remote & clears dirty/conflict.
    root.querySelector<HTMLButtonElement>("#conflict-accept-remote")!.click();
    expect(titleEl.value).toBe("Remote v3");
    expect(textEl.value).toBe("Remote v3 body.");
    expect(view.draft.dirty).toBe(false);
    expect(view.draft.conflict).toBe(false);
    expect(conflictBannerEl.classList.contains("visible")).toBe(false);

    // Step 4B: local dirty edit + normal Apply carries expectedRevision (no force) -> server returns conflict.
    titleEl.value = "Local Override";
    textEl.value = "Local body to force";
    root
      .querySelector<HTMLFormElement>("#note-form")!
      .dispatchEvent(new Event("input", { bubbles: true }));
    remoteState = {
      ...remoteState,
      model: { title: "Remote v4", text: "Remote v4 body." },
      revision: 4,
    };
    forceConflictOnce = true;

    root
      .querySelector<HTMLFormElement>("#note-form")!
      .dispatchEvent(new Event("submit", { cancelable: true }));
    await flushMicrotasks();

    expect(updateCalls).toHaveLength(1);
    expect(updateCalls[0]).toEqual({
      title: "Local Override",
      text: "Local body to force",
      expectedRevision: 3,
    });
    expect(updateCalls[0]!["force"]).toBeUndefined();
    expect(titleEl.value).toBe("Local Override");
    expect(conflictBannerEl.classList.contains("visible")).toBe(true);
    expect(conflictBannerEl.textContent).toContain("rev 4");

    // Step 5A: click "保留本地并强制应用" -> calls update_note with force: true, clears conflict.
    root.querySelector<HTMLButtonElement>("#conflict-keep-local")!.click();
    await flushMicrotasks();

    expect(updateCalls).toHaveLength(2);
    expect(updateCalls[1]).toEqual({
      title: "Local Override",
      text: "Local body to force",
      expectedRevision: 3,
      force: true,
    });
    expect(view.draft.conflict).toBe(false);
    expect(view.draft.dirty).toBe(false);
    expect(view.draft.revision).toBe(5);
    expect(revisionEl.textContent).toBe("rev 5");
    expect(conflictBannerEl.classList.contains("visible")).toBe(false);

    // Manual refresh, theme change, checkpoint, and finish.
    host.dispatchFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: { theme: "light" },
    });
    expect(document.documentElement.getAttribute("data-theme")).toBe("light");

    root.querySelector<HTMLButtonElement>("#refresh")!.click();
    await flushMicrotasks();

    root.querySelector<HTMLButtonElement>("#checkpoint")!.click();
    await flushMicrotasks();
    expect(root.querySelector("#status")!.textContent).toContain(
      "bafy-checkpoint-cid",
    );

    root.querySelector<HTMLButtonElement>("#finish")!.click();
    await flushMicrotasks();
    expect(root.querySelector("#status")!.textContent).toContain("已完成");
    expect(root.querySelector<HTMLButtonElement>("#apply")!.disabled).toBe(
      true,
    );

    // Teardown quietly cleans up without extra outbound messages after ack.
    const countBeforeTeardown = host.sent.length;
    host.dispatchFromHost({
      jsonrpc: "2.0",
      id: "td-1",
      method: "ui/resource-teardown",
      params: {},
    });
    await vi.advanceTimersByTimeAsync(5000);
    await flushMicrotasks();
    expect(host.sent.length).toBe(countBeforeTeardown + 1);
    expect(host.sent[host.sent.length - 1]).toEqual({
      jsonrpc: "2.0",
      id: "td-1",
      result: {},
    });
  });

  it("supports cancel, error reporting, JSON content fallback, and dispose", async () => {
    const host = createHostHarness();
    host.toolHandlers.set("session_state", () => ({
      content: [
        {
          type: "text",
          text: JSON.stringify({
            model: { title: "JSON Fallback", text: "Body" },
            revision: 0,
            readOnly: false,
            status: "open",
            bundle: { cid: "bafy-test" },
          }),
        },
      ],
    }));
    host.toolHandlers.set("update_note", () => ({
      content: [{ type: "text", text: "not-json" }],
    }));
    host.toolHandlers.set("cancel", () => ({
      structuredContent: { status: "cancelled" },
    }));

    const root = document.createElement("div");
    document.body.appendChild(root);
    const view = await mountMcpNoteView({
      root,
      document,
      window,
      pollIntervalMs: 1500,
    });

    await view.refresh();
    await flushMicrotasks();
    expect(root.querySelector<HTMLInputElement>("#title")!.value).toBe(
      "JSON Fallback",
    );

    // Invalid update_note response reports error in status.
    root
      .querySelector<HTMLFormElement>("#note-form")!
      .dispatchEvent(new Event("submit", { cancelable: true }));
    await flushMicrotasks();
    expect(root.querySelector("#status")!.textContent).toContain(
      "Invalid update_note response",
    );

    // Cancel terminates session cleanly.
    root.querySelector<HTMLButtonElement>("#cancel")!.click();
    await flushMicrotasks();
    expect(root.querySelector("#status")!.textContent).toContain("已取消");

    view.dispose();
    expect(view.client.closed).toBe(true);

    // Pure helper fallback title formatting.
    expect(
      formatFocusContext({
        bundleCid: "bafy-test",
        revision: 0,
        readOnly: true,
        block: null,
        fallbackTitle: "   ",
      }),
    ).toContain("excerpt:\n(Untitled)");
  });

  it("handles read-only snapshots, polling errors, malformed payloads, and removed selected blocks", async () => {
    const host = createHostHarness();
    let pollResponse: unknown = {
      structuredContent: {
        model: { title: "RO Note", text: "# S1\n\nParagraph 1\n\nParagraph 2" },
        revision: 1,
        readOnly: true,
        status: "open",
      },
    };
    let shouldThrow = false;
    host.toolHandlers.set("session_state", () => {
      if (shouldThrow) throw new Error("poll failed");
      return pollResponse;
    });

    const root = document.createElement("div");
    document.body.appendChild(root);
    const view = await mountMcpNoteView({
      root,
      document,
      window,
      pollIntervalMs: 1500,
    });

    // Malformed tool-result is safely ignored.
    host.dispatchFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: { structuredContent: { model: { title: 123 }, revision: "bad" } },
    });
    await flushMicrotasks();

    // Polling loads readOnly snapshot (without bundle object -> bundleCid falls back to "unknown").
    await view.refresh();
    await flushMicrotasks();
    expect(root.querySelector("#mode-badge")!.textContent).toBe("read-only");
    expect(root.querySelector<HTMLButtonElement>("#apply")!.disabled).toBe(
      true,
    );

    // Select last block, then update to shorter note so selected block disappears cleanly.
    const allBlocks = root.querySelectorAll<HTMLButtonElement>(".block-item");
    allBlocks[allBlocks.length - 1]!.click();
    pollResponse = {
      structuredContent: {
        model: { title: "Short", text: "" },
        revision: 2,
        readOnly: true,
        status: "finished",
        bundle: { cid: "bafy-ro" },
      },
    };
    await view.refresh();
    await flushMicrotasks();
    expect(root.querySelectorAll(".block-item")).toHaveLength(1);
    expect(root.querySelector<HTMLButtonElement>("#refresh")!.disabled).toBe(
      true,
    );

    // Trigger polling error path on a fresh view.
    view.dispose();
    shouldThrow = true;
    const root2 = document.createElement("div");
    document.body.appendChild(root2);
    const view2 = await mountMcpNoteView({
      root: root2,
      document,
      window,
      pollIntervalMs: 1500,
    });
    await view2.refresh();
    await flushMicrotasks();
    expect(root2.querySelector("#status")!.textContent).toContain(
      "poll failed",
    );

    // Non-matching update response payload.
    host.toolHandlers.set("update_note", () => ({
      structuredContent: {
        status: "unknown",
        model: { title: "a", text: "b" },
        revision: 1,
      },
    }));
    root2
      .querySelector<HTMLFormElement>("#note-form")!
      .dispatchEvent(new Event("submit", { cancelable: true }));
    await flushMicrotasks();
    expect(root2.querySelector("#status")!.textContent).toContain(
      "Invalid update_note response",
    );

    // Checkpoint without bundleCid falls back to "saved".
    host.toolHandlers.set("checkpoint", () => ({ content: [] }));
    root2.querySelector<HTMLButtonElement>("#checkpoint")!.click();
    await flushMicrotasks();
    expect(root2.querySelector("#status")!.textContent).toContain("saved");

    view2.dispose();
  });

  it("reports isError tool failures for checkpoint, finish, and cancel without terminating and allows retry", async () => {
    const host = createHostHarness();
    let pollCount = 0;
    host.toolHandlers.set("session_state", () => {
      pollCount += 1;
      return {
        structuredContent: {
          model: { title: "Retry Note", text: "Body" },
          revision: pollCount,
          readOnly: false,
          status: "open",
          bundle: { cid: "bafy-retry" },
        },
      };
    });

    // --- 1. checkpoint fails with isError, then succeeds on retry ---
    let checkpointAttempt = 0;
    host.toolHandlers.set("checkpoint", () => {
      checkpointAttempt += 1;
      if (checkpointAttempt === 1) {
        return {
          isError: true,
          content: [{ type: "text", text: "storage failed" }],
        };
      }
      if (checkpointAttempt === 2) {
        return { isError: true, content: [] };
      }
      return {
        structuredContent: {
          bundleCid: "bafy-checkpoint-ok",
          revision: pollCount,
        },
      };
    });

    // --- 2. finish fails with isError, then succeeds on retry ---
    let finishAttempt = 0;
    host.toolHandlers.set("finish", () => {
      finishAttempt += 1;
      if (finishAttempt === 1) {
        return {
          isError: true,
          content: [{ type: "text", text: "storage failed" }],
        };
      }
      return {
        structuredContent: { status: "finished", bundleCid: "bafy-final-ok" },
      };
    });

    const root1 = document.createElement("div");
    document.body.appendChild(root1);
    const view1 = await mountMcpNoteView({
      root: root1,
      document,
      window,
      pollIntervalMs: 1500,
    });

    const status1 = root1.querySelector<HTMLElement>("#status")!;
    const applyBtn1 = root1.querySelector<HTMLButtonElement>("#apply")!;
    const checkpointBtn1 =
      root1.querySelector<HTMLButtonElement>("#checkpoint")!;
    const finishBtn1 = root1.querySelector<HTMLButtonElement>("#finish")!;
    const cancelBtn1 = root1.querySelector<HTMLButtonElement>("#cancel")!;

    // checkpoint error with text
    checkpointBtn1.click();
    await flushMicrotasks();
    expect(status1.textContent).toBe("storage failed");
    expect(checkpointBtn1.disabled).toBe(false);
    expect(finishBtn1.disabled).toBe(false);
    expect(cancelBtn1.disabled).toBe(false);
    expect(applyBtn1.disabled).toBe(false);

    // checkpoint error with empty content falls back to "<toolName> failed"
    checkpointBtn1.click();
    await flushMicrotasks();
    expect(status1.textContent).toBe("checkpoint failed");
    expect(checkpointBtn1.disabled).toBe(false);

    // checkpoint retry succeeds
    checkpointBtn1.click();
    await flushMicrotasks();
    expect(status1.textContent).toContain("bafy-checkpoint-ok");
    expect(checkpointBtn1.disabled).toBe(false);

    // finish fails -> not terminated, buttons stay enabled, polling continues
    const pollsBeforeFinishFail = pollCount;
    finishBtn1.click();
    await flushMicrotasks();
    expect(status1.textContent).toBe("storage failed");
    expect(finishBtn1.disabled).toBe(false);
    expect(applyBtn1.disabled).toBe(false);
    expect(checkpointBtn1.disabled).toBe(false);
    expect(cancelBtn1.disabled).toBe(false);

    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();
    expect(pollCount).toBeGreaterThan(pollsBeforeFinishFail);

    // finish retry succeeds -> terminated, buttons disabled, polling stopped
    finishBtn1.click();
    await flushMicrotasks();
    expect(status1.textContent).toContain("已完成");
    expect(finishBtn1.disabled).toBe(true);
    expect(applyBtn1.disabled).toBe(true);
    expect(checkpointBtn1.disabled).toBe(true);
    expect(cancelBtn1.disabled).toBe(true);

    const pollsAfterFinish = pollCount;
    await vi.advanceTimersByTimeAsync(3000);
    await flushMicrotasks();
    expect(pollCount).toBe(pollsAfterFinish);
    view1.dispose();

    // --- 3. cancel fails with isError, then succeeds on retry ---
    let cancelAttempt = 0;
    host.toolHandlers.set("cancel", () => {
      cancelAttempt += 1;
      if (cancelAttempt === 1) {
        return {
          isError: true,
          content: [{ type: "text", text: "storage failed" }],
        };
      }
      return { structuredContent: { status: "cancelled" } };
    });

    const root2 = document.createElement("div");
    document.body.appendChild(root2);
    const view2 = await mountMcpNoteView({
      root: root2,
      document,
      window,
      pollIntervalMs: 1500,
    });

    const status2 = root2.querySelector<HTMLElement>("#status")!;
    const applyBtn2 = root2.querySelector<HTMLButtonElement>("#apply")!;
    const checkpointBtn2 =
      root2.querySelector<HTMLButtonElement>("#checkpoint")!;
    const finishBtn2 = root2.querySelector<HTMLButtonElement>("#finish")!;
    const cancelBtn2 = root2.querySelector<HTMLButtonElement>("#cancel")!;

    const pollsBeforeCancelFail = pollCount;
    cancelBtn2.click();
    await flushMicrotasks();
    expect(status2.textContent).toBe("storage failed");
    expect(cancelBtn2.disabled).toBe(false);
    expect(finishBtn2.disabled).toBe(false);
    expect(checkpointBtn2.disabled).toBe(false);
    expect(applyBtn2.disabled).toBe(false);

    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();
    expect(pollCount).toBeGreaterThan(pollsBeforeCancelFail);

    // cancel retry succeeds -> terminated, buttons disabled, polling stopped
    cancelBtn2.click();
    await flushMicrotasks();
    expect(status2.textContent).toContain("已取消");
    expect(cancelBtn2.disabled).toBe(true);
    expect(finishBtn2.disabled).toBe(true);
    expect(checkpointBtn2.disabled).toBe(true);
    expect(applyBtn2.disabled).toBe(true);

    const pollsAfterCancel = pollCount;
    await vi.advanceTimersByTimeAsync(3000);
    await flushMicrotasks();
    expect(pollCount).toBe(pollsAfterCancel);
    view2.dispose();
  });

  it("classifies session-ended errors and stops polling into read-only snapshot mode when host removes session tools", async () => {
    expect(
      isSessionEndedError(
        new Error(
          "Request session.mcp.apps.callTool failed with message: MCP tool not found on ipab-m2: session_state",
        ),
      ),
    ).toBe(true);
    expect(isSessionEndedError("Unknown tool: session_state")).toBe(true);
    expect(isSessionEndedError(new Error("Session s1 is closed"))).toBe(true);
    expect(isSessionEndedError(new Error("Session s1 does not exist"))).toBe(
      true,
    );
    expect(isSessionEndedError(new Error("Open session is finished"))).toBe(
      true,
    );
    expect(isSessionEndedError(new Error("Open session is cancelled"))).toBe(
      true,
    );
    expect(isSessionEndedError(new Error("temporary network timeout"))).toBe(
      false,
    );
    expect(isSessionEndedError(null)).toBe(false);
    expect(isSessionEndedError("")).toBe(false);

    const host = createHostHarness();
    let sessionRemoved = false;
    host.toolHandlers.set("session_state", () => {
      if (sessionRemoved) {
        throw new Error(
          "Request session.mcp.apps.callTool failed with message: MCP tool not found on ipab-m2: session_state",
        );
      }
      return {
        structuredContent: {
          model: { title: "Live Note", text: "Hello" },
          revision: 1,
          readOnly: false,
          status: "open",
          bundle: { cid: "bafy-live" },
        },
      };
    });

    const root = document.createElement("div");
    document.body.appendChild(root);
    const view = await mountMcpNoteView({
      root,
      document,
      window,
      pollIntervalMs: 1500,
    });

    // First poll succeeds.
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();
    expect(root.querySelector<HTMLInputElement>("#title")!.value).toBe(
      "Live Note",
    );

    // Agent finishes/closes the session; next poll throws MCP tool not found.
    sessionRemoved = true;
    await vi.advanceTimersByTimeAsync(1500);
    await flushMicrotasks();

    const statusText = root.querySelector<HTMLElement>("#status")!.textContent;
    expect(statusText).toBe(
      "会话已结束（可能已由 Agent 完成或关闭），当前视图已切换为只读快照。",
    );
    expect(statusText).not.toContain("MCP tool not found");

    expect(root.querySelector<HTMLButtonElement>("#apply")!.disabled).toBe(
      true,
    );
    expect(root.querySelector<HTMLButtonElement>("#checkpoint")!.disabled).toBe(
      true,
    );
    expect(root.querySelector<HTMLButtonElement>("#finish")!.disabled).toBe(
      true,
    );
    expect(root.querySelector<HTMLButtonElement>("#cancel")!.disabled).toBe(
      true,
    );
    expect(root.querySelector<HTMLButtonElement>("#refresh")!.disabled).toBe(
      true,
    );
    expect(
      root.querySelector<HTMLButtonElement>("#conflict-keep-local")!.disabled,
    ).toBe(true);
    expect(
      root.querySelector<HTMLButtonElement>("#conflict-accept-remote")!
        .disabled,
    ).toBe(true);
    expect(root.querySelector<HTMLInputElement>("#title")!.readOnly).toBe(true);
    expect(root.querySelector<HTMLTextAreaElement>("#text")!.readOnly).toBe(
      true,
    );

    // Advancing multiple polling intervals emits zero new tools/call requests.
    const toolCallsAfterEnd = host.sent.filter(
      (msg) => msg.method === "tools/call",
    ).length;
    await vi.advanceTimersByTimeAsync(1500 * 5);
    await flushMicrotasks();
    expect(host.sent.filter((msg) => msg.method === "tools/call").length).toBe(
      toolCallsAfterEnd,
    );

    view.dispose();

    // Manual refresh hitting isError session-ended payload also transitions to read-only snapshot.
    host.toolHandlers.set("session_state", () => ({
      isError: true,
      content: [{ type: "text", text: "Open session is closed" }],
    }));
    const root2 = document.createElement("div");
    document.body.appendChild(root2);
    const view2 = await mountMcpNoteView({
      root: root2,
      document,
      window,
      pollIntervalMs: 1500,
    });
    root2.querySelector<HTMLButtonElement>("#refresh")!.click();
    await flushMicrotasks();

    expect(root2.querySelector<HTMLElement>("#status")!.textContent).toBe(
      "会话已结束（可能已由 Agent 完成或关闭），当前视图已切换为只读快照。",
    );
    expect(root2.querySelector<HTMLButtonElement>("#refresh")!.disabled).toBe(
      true,
    );
    expect(root2.querySelector<HTMLButtonElement>("#apply")!.disabled).toBe(
      true,
    );

    const toolCallsAfterManualEnd = host.sent.filter(
      (msg) => msg.method === "tools/call",
    ).length;
    await vi.advanceTimersByTimeAsync(1500 * 3);
    await flushMicrotasks();
    expect(host.sent.filter((msg) => msg.method === "tools/call").length).toBe(
      toolCallsAfterManualEnd,
    );

    view2.dispose();
  });

  it("uses default mount options, handles action session-ended errors, empty themes, and default status", async () => {
    const host = createHostHarness();
    host.toolHandlers.set("session_state", () => ({
      structuredContent: {
        model: { title: "Default Mount", text: "Hello" },
        revision: 1,
        readOnly: false,
      },
    }));
    host.toolHandlers.set("update_note", () => ({
      structuredContent: {
        status: "updated",
        model: null,
        revision: 2,
      },
    }));
    host.toolHandlers.set("checkpoint", () => ({
      isError: true,
      content: [{ type: "text", text: "Open session is closed" }],
    }));

    const view = await mountMcpNoteView();
    await view.refresh();
    await flushMicrotasks();

    // Empty theme notification is ignored without throwing.
    host.dispatchFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/host-context-changed",
      params: { theme: "" },
    });

    // Invalid model in update_note response reports error cleanly.
    document.body
      .querySelector<HTMLFormElement>("#note-form")!
      .dispatchEvent(new Event("submit", { cancelable: true }));
    await flushMicrotasks();
    expect(document.body.querySelector("#status")!.textContent).toContain(
      "Invalid update_note response",
    );

    // Action hitting session-ended error transitions to read-only snapshot.
    document.body.querySelector<HTMLButtonElement>("#checkpoint")!.click();
    await flushMicrotasks();
    expect(document.body.querySelector("#status")!.textContent).toBe(
      "会话已结束（可能已由 Agent 完成或关闭），当前视图已切换为只读快照。",
    );
    expect(
      document.body.querySelector<HTMLButtonElement>("#checkpoint")!.disabled,
    ).toBe(true);

    view.dispose();
  });
});

describe(
  "open-note realtime sync, conditional Save & CAS conflict UI (TC-16)",
  { tags: ["unit"] },
  () => {
    beforeEach(() => {
      vi.useFakeTimers();
      document.head.replaceChildren();
      document.body.replaceChildren();
      document.documentElement.removeAttribute("data-theme");
    });

    afterEach(() => {
      vi.useRealTimers();
      vi.restoreAllMocks();
    });

    it("auto-syncs non-dirty view on session-updated, guards dirty edits, handles Save + CAS conflict overwrite, and ends on session-ended", async () => {
      const host = createHostHarness();
      const targetUri = "ipab://local/demo/memo-doc";
      const initialBaseCid =
        "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
      const savedCid1 = "bafyreisavedcid0001";
      const remoteCid = "bafyreiremotecid0002";
      const localCid = "bafyreilocalcid0003";

      let remoteState = {
        model: { title: "Initial Note", text: "Initial body" },
        revision: 0,
        readOnly: false,
        status: "open",
        bundle: { cid: initialBaseCid },
        target: {
          uri: targetUri,
          writable: true,
          baseCid: initialBaseCid,
        },
      };

      const saveCalls: Array<Record<string, unknown>> = [];
      let saveMode: "ok" | "conflict" = "ok";

      host.toolHandlers.set("session_state", () => ({
        structuredContent: remoteState,
      }));
      host.toolHandlers.set("save", (args) => {
        saveCalls.push(args);
        if (saveMode === "conflict" && args["expectCid"] !== remoteCid) {
          return {
            isError: false,
            structuredContent: {
              status: "conflict",
              uri: targetUri,
              baseCid: remoteState.target.baseCid,
              localCid,
              remoteCid,
              revision: remoteState.revision,
            },
          };
        }
        const nextCid = args["expectCid"] === remoteCid ? localCid : savedCid1;
        const previousCid =
          typeof args["expectCid"] === "string"
            ? args["expectCid"]
            : remoteState.target.baseCid;
        remoteState = {
          ...remoteState,
          target: { ...remoteState.target, baseCid: nextCid },
        };
        return {
          isError: false,
          structuredContent: {
            status: "saved",
            uri: targetUri,
            bundleCid: nextCid,
            previousCid,
            revision: remoteState.revision,
          },
        };
      });

      const root = document.createElement("div");
      document.body.appendChild(root);

      const view = await mountMcpNoteView({
        root,
        document,
        window,
        pollIntervalMs: 60_000,
        updateDebounceMs: 20,
      });

      // Initial snapshot via tool-result renders Save button and baseCid badge.
      host.dispatchFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: { structuredContent: remoteState },
      });
      await flushMicrotasks();

      const titleEl = root.querySelector<HTMLInputElement>("#title")!;
      const textEl = root.querySelector<HTMLTextAreaElement>("#text")!;
      const saveBtn = root.querySelector<HTMLButtonElement>("#save")!;
      const targetBadgeEl = root.querySelector<HTMLElement>("#target-badge")!;
      const conflictBannerEl =
        root.querySelector<HTMLElement>("#conflict-banner")!;
      const saveConflictBannerEl = root.querySelector<HTMLElement>(
        "#save-conflict-banner",
      )!;
      const saveConflictMsgEl = root.querySelector<HTMLElement>(
        "#save-conflict-message",
      )!;

      expect(saveBtn.hidden).toBe(false);
      expect(saveBtn.disabled).toBe(false);
      expect(targetBadgeEl.hidden).toBe(false);
      expect(targetBadgeEl.textContent).toContain(targetUri);
      expect(targetBadgeEl.textContent).toContain(initialBaseCid);

      // Step 2: Non-dirty realtime update via ui/notifications/session-updated (no fallback poll needed).
      remoteState = {
        ...remoteState,
        model: { title: "Agent Push", text: "Realtime synced body" },
        revision: 1,
      };
      host.dispatchFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/session-updated",
        params: {
          sessionId: "s1",
          eventSeq: 1,
          status: "active",
          revision: 1,
          targetBaseCid: initialBaseCid,
        },
      });
      await vi.advanceTimersByTimeAsync(25);
      await flushMicrotasks();

      expect(titleEl.value).toBe("Agent Push");
      expect(textEl.value).toBe("Realtime synced body");
      expect(root.querySelector("#revision")!.textContent).toBe("rev 1");

      // Step 3: Dirty local draft + realtime update protects local input & shows notice banner.
      titleEl.value = "My Unsaved Draft";
      textEl.value = "Do not overwrite me";
      root
        .querySelector<HTMLFormElement>("#note-form")!
        .dispatchEvent(new Event("input", { bubbles: true }));
      expect(view.draft.dirty).toBe(true);

      remoteState = {
        ...remoteState,
        model: { title: "Remote Rev 2", text: "Remote body 2" },
        revision: 2,
      };
      host.dispatchFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/session-updated",
        params: {
          sessionId: "s1",
          eventSeq: 2,
          status: "active",
          revision: 2,
          targetBaseCid: initialBaseCid,
        },
      });
      await vi.advanceTimersByTimeAsync(25);
      await flushMicrotasks();

      expect(titleEl.value).toBe("My Unsaved Draft");
      expect(textEl.value).toBe("Do not overwrite me");
      expect(conflictBannerEl.classList.contains("visible")).toBe(true);
      expect(conflictBannerEl.textContent).toContain("rev 2");

      // Dismiss notice ("保留本地草稿") keeps dirty draft intact and hides banner.
      root.querySelector<HTMLButtonElement>("#conflict-dismiss")!.click();
      expect(titleEl.value).toBe("My Unsaved Draft");
      expect(view.draft.dirty).toBe(true);
      expect(conflictBannerEl.classList.contains("visible")).toBe(false);

      // Accept remote to clear dirty state before testing clean Save flow.
      root.querySelector<HTMLButtonElement>("#conflict-accept-remote")!.click();
      expect(view.draft.dirty).toBe(false);

      // Step 4: Normal Save updates baseCid and keeps session open.
      saveBtn.click();
      await flushMicrotasks();
      expect(saveCalls).toHaveLength(1);
      expect(saveCalls[0]).toEqual({});
      expect(targetBadgeEl.textContent).toContain(savedCid1);
      expect(saveConflictBannerEl.classList.contains("visible")).toBe(false);

      // Step 5: Save returning status: "conflict" (isError: false) renders conflict banner with 3 CIDs.
      saveMode = "conflict";
      saveBtn.click();
      await flushMicrotasks();

      expect(saveConflictBannerEl.classList.contains("visible")).toBe(true);
      expect(saveConflictMsgEl.textContent).toContain(savedCid1);
      expect(saveConflictMsgEl.textContent).toContain(localCid);
      expect(saveConflictMsgEl.textContent).toContain(remoteCid);

      // Dismiss conflict banner cleanly.
      root.querySelector<HTMLButtonElement>("#save-conflict-dismiss")!.click();
      expect(saveConflictBannerEl.classList.contains("visible")).toBe(false);

      // Trigger conflict again and overwrite with expectCid: remoteCid.
      saveBtn.click();
      await flushMicrotasks();
      expect(saveConflictBannerEl.classList.contains("visible")).toBe(true);

      root
        .querySelector<HTMLButtonElement>("#save-conflict-overwrite")!
        .click();
      await flushMicrotasks();

      expect(saveCalls[saveCalls.length - 1]).toEqual({ expectCid: remoteCid });
      expect(saveConflictBannerEl.classList.contains("visible")).toBe(false);
      expect(targetBadgeEl.textContent).toContain(localCid);

      // Session-ended push notification immediately switches view to read-only snapshot.
      host.dispatchFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/session-updated",
        params: {
          sessionId: "s1",
          eventSeq: 3,
          status: "finished",
          revision: 2,
          targetBaseCid: localCid,
        },
      });
      await flushMicrotasks();

      expect(saveBtn.disabled).toBe(true);
      expect(root.querySelector<HTMLButtonElement>("#apply")!.disabled).toBe(
        true,
      );
      expect(titleEl.readOnly).toBe(true);
      expect(textEl.readOnly).toBe(true);
      expect(root.querySelector("#status")!.textContent).toContain("只读快照");

      view.dispose();
    });

    it("hides and disables Save button when target is null (bare CID / local dir) or not writable", async () => {
      const host = createHostHarness();
      const root = document.createElement("div");
      document.body.appendChild(root);

      const view = await mountMcpNoteView({
        root,
        document,
        window,
        pollIntervalMs: 60_000,
      });

      host.dispatchFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          structuredContent: {
            model: { title: "Bare CID Note", text: "Body" },
            revision: 0,
            readOnly: false,
            status: "open",
            bundle: { cid: "bafy-bare" },
            target: null,
          },
        },
      });
      await flushMicrotasks();

      const saveBtn = root.querySelector<HTMLButtonElement>("#save")!;
      const targetBadgeEl = root.querySelector<HTMLElement>("#target-badge")!;
      expect(saveBtn.hidden).toBe(true);
      expect(saveBtn.disabled).toBe(true);
      expect(targetBadgeEl.hidden).toBe(true);

      // Non-writable URI target also hides/disables Save button.
      host.dispatchFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: {
          structuredContent: {
            model: { title: "Readonly URI Note", text: "Body" },
            revision: 1,
            readOnly: false,
            status: "open",
            bundle: { cid: "bafy-ro-uri" },
            target: {
              uri: "ipab://remote/ro/note",
              writable: false,
              baseCid: "bafy-ro-uri",
            },
          },
        },
      });
      await flushMicrotasks();

      expect(saveBtn.hidden).toBe(true);
      expect(saveBtn.disabled).toBe(true);
      expect(targetBadgeEl.hidden).toBe(false);
      expect(targetBadgeEl.textContent).toContain("read-only");

      view.dispose();
    });

    it("flushes dirty local draft via update_note before save, checkpoint, and finish, and aborts on revision conflict", async () => {
      const host = createHostHarness();
      const targetUri = "ipab://local/demo/direct-save";
      const baseCid = "bafyreibase0001";
      const savedCid = "bafyreisaved0002";

      let remoteState = {
        model: { title: "Initial", text: "Initial body" },
        revision: 1,
        readOnly: false,
        status: "open",
        bundle: { cid: baseCid },
        target: { uri: targetUri, writable: true, baseCid },
      };

      const callOrder: string[] = [];
      let conflictNextUpdate = false;

      host.toolHandlers.set("session_state", () => ({
        structuredContent: remoteState,
      }));
      host.toolHandlers.set("update_note", (args) => {
        callOrder.push("update_note");
        if (conflictNextUpdate) {
          conflictNextUpdate = false;
          return {
            structuredContent: {
              status: "conflict",
              model: { title: "Remote Newer", text: "Remote body" },
              revision: remoteState.revision + 1,
              expectedRevision: args["expectedRevision"],
            },
          };
        }
        remoteState = {
          ...remoteState,
          model: {
            title: String(args["title"]),
            text: String(args["text"]),
          },
          revision: remoteState.revision + 1,
        };
        return {
          structuredContent: {
            status: "updated",
            model: remoteState.model,
            revision: remoteState.revision,
          },
        };
      });
      host.toolHandlers.set("save", () => {
        callOrder.push("save");
        remoteState = {
          ...remoteState,
          target: { ...remoteState.target, baseCid: savedCid },
        };
        return {
          isError: false,
          structuredContent: {
            status: "saved",
            uri: targetUri,
            bundleCid: savedCid,
            previousCid: baseCid,
            revision: remoteState.revision,
          },
        };
      });
      host.toolHandlers.set("checkpoint", () => {
        callOrder.push("checkpoint");
        return {
          structuredContent: {
            bundleCid: "bafy-cp-direct",
            revision: remoteState.revision,
          },
        };
      });
      host.toolHandlers.set("finish", () => {
        callOrder.push("finish");
        return {
          structuredContent: {
            status: "finished",
            bundleCid: "bafy-fin-direct",
          },
        };
      });

      const root = document.createElement("div");
      document.body.appendChild(root);

      const view = await mountMcpNoteView({
        root,
        document,
        window,
        pollIntervalMs: 60_000,
      });

      host.dispatchFromHost({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: { structuredContent: remoteState },
      });
      await flushMicrotasks();

      const titleEl = root.querySelector<HTMLInputElement>("#title")!;
      const textEl = root.querySelector<HTMLTextAreaElement>("#text")!;
      const formEl = root.querySelector<HTMLFormElement>("#note-form")!;
      const saveBtn = root.querySelector<HTMLButtonElement>("#save")!;
      const checkpointBtn =
        root.querySelector<HTMLButtonElement>("#checkpoint")!;
      const finishBtn = root.querySelector<HTMLButtonElement>("#finish")!;
      const conflictBannerEl =
        root.querySelector<HTMLElement>("#conflict-banner")!;

      // 1. Edit form and click Save directly -> flushes update_note then calls save.
      titleEl.value = "Edited Directly";
      textEl.value = "Body edited without clicking Apply";
      formEl.dispatchEvent(new Event("input", { bubbles: true }));
      expect(view.draft.dirty).toBe(true);

      saveBtn.click();
      await flushMicrotasks();

      expect(callOrder).toEqual(["update_note", "save"]);
      expect(view.draft.dirty).toBe(false);
      expect(remoteState.model).toEqual({
        title: "Edited Directly",
        text: "Body edited without clicking Apply",
      });
      expect(root.querySelector("#target-badge")!.textContent).toContain(
        savedCid,
      );

      // 2. Edit form and click Save when update_note returns conflict -> aborts save.
      callOrder.length = 0;
      titleEl.value = "Conflicting Edit";
      textEl.value = "Will hit revision conflict";
      formEl.dispatchEvent(new Event("input", { bubbles: true }));
      conflictNextUpdate = true;

      saveBtn.click();
      await flushMicrotasks();

      expect(callOrder).toEqual(["update_note"]);
      expect(view.draft.dirty).toBe(true);
      expect(conflictBannerEl.classList.contains("visible")).toBe(true);

      // 3. Edit and click Checkpoint directly -> flushes update_note then calls checkpoint.
      callOrder.length = 0;
      titleEl.value = "Checkpoint Direct";
      textEl.value = "Checkpoint body";
      formEl.dispatchEvent(new Event("input", { bubbles: true }));

      checkpointBtn.click();
      await flushMicrotasks();

      expect(callOrder).toEqual(["update_note", "checkpoint"]);
      expect(view.draft.dirty).toBe(false);

      // 4. Edit and click Finish directly -> flushes update_note then calls finish.
      callOrder.length = 0;
      titleEl.value = "Finish Direct";
      textEl.value = "Finish body";
      formEl.dispatchEvent(new Event("input", { bubbles: true }));

      finishBtn.click();
      await flushMicrotasks();

      expect(callOrder).toEqual(["update_note", "finish"]);
      expect(view.draft.dirty).toBe(false);
      expect(root.querySelector("#status")!.textContent).toContain("已完成");

      view.dispose();
    });

    it("handles unchanged/invalid save responses, direct Apply click, and aborts save/checkpoint/finish when dirty flush conflicts", async () => {
      const host = createHostHarness();
      const targetUri = "ipab://local/demo/memo-edge";
      const baseCid = "bafyreiedge0001";
      let updateMode: "updated" | "conflict" = "updated";
      let saveMode: "unchanged" | "invalid" = "unchanged";

      host.toolHandlers.set("session_state", () => ({
        structuredContent: {
          model: { title: "Edge", text: "Body" },
          revision: 1,
          readOnly: false,
          status: "open",
          bundle: { cid: baseCid },
          target: { uri: targetUri, writable: true, baseCid },
        },
      }));
      host.toolHandlers.set("update_note", (args) => {
        if (updateMode === "conflict") {
          return {
            structuredContent: {
              status: "conflict",
              model: { title: "Remote", text: "Remote body" },
              revision: 3,
              expectedRevision: args["expectedRevision"],
            },
          };
        }
        return {
          structuredContent: {
            status: "updated",
            model: {
              title: typeof args["title"] === "string" ? args["title"] : "Edge",
              text: typeof args["text"] === "string" ? args["text"] : "Body",
            },
            revision: 2,
          },
        };
      });
      host.toolHandlers.set("save", () => {
        if (saveMode === "invalid") {
          return { structuredContent: { status: "bogus" } };
        }
        return {
          structuredContent: {
            status: "unchanged",
            uri: targetUri,
            bundleCid: baseCid,
            revision: 2,
          },
        };
      });
      const checkpointSpy = vi.fn(() => ({
        structuredContent: { bundleCid: baseCid },
      }));
      const finishSpy = vi.fn(() => ({
        structuredContent: { bundleCid: baseCid },
      }));
      host.toolHandlers.set("checkpoint", checkpointSpy);
      host.toolHandlers.set("finish", finishSpy);

      const root = document.createElement("div");
      document.body.appendChild(root);
      const view = await mountMcpNoteView({
        root,
        document,
        window,
        pollIntervalMs: 1500,
      });
      await view.refresh();
      await flushMicrotasks();

      const titleEl = root.querySelector<HTMLInputElement>("#title")!;
      const formEl = root.querySelector<HTMLFormElement>("#note-form")!;
      const applyBtn = root.querySelector<HTMLButtonElement>("#apply")!;
      const saveBtn = root.querySelector<HTMLButtonElement>("#save")!;
      const checkpointBtn =
        root.querySelector<HTMLButtonElement>("#checkpoint")!;
      const finishBtn = root.querySelector<HTMLButtonElement>("#finish")!;
      const statusEl = root.querySelector<HTMLElement>("#status")!;

      // Direct Apply button click
      titleEl.value = "Applied Direct";
      formEl.dispatchEvent(new Event("input", { bubbles: true }));
      applyBtn.click();
      await flushMicrotasks();
      expect(view.draft.dirty).toBe(false);

      // Save returning unchanged status
      saveBtn.click();
      await flushMicrotasks();
      expect(statusEl.textContent).toContain("目标无变更");

      // Save returning invalid payload
      saveMode = "invalid";
      saveBtn.click();
      await flushMicrotasks();
      expect(statusEl.textContent).toContain("Invalid save response");

      // Dirty flush returning conflict aborts save, checkpoint, and finish
      updateMode = "conflict";
      titleEl.value = "Conflicting";
      formEl.dispatchEvent(new Event("input", { bubbles: true }));
      saveBtn.click();
      await flushMicrotasks();
      expect(view.draft.conflict).toBe(true);

      checkpointBtn.click();
      await flushMicrotasks();
      expect(checkpointSpy).not.toHaveBeenCalled();

      finishBtn.click();
      await flushMicrotasks();
      expect(finishSpy).not.toHaveBeenCalled();

      view.dispose();
    });
  },
);
