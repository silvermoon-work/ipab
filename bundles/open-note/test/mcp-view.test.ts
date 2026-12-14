// @vitest-environment jsdom
import type { OpenSessionViewState } from "@ipab/open-sdk/mcp-apps/view";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { isSessionEndedError, mountMcpNoteView } from "../src/mcp-view.js";
import type { NoteModel } from "../src/model.js";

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
        void Promise.resolve()
          .then(() => handler(args))
          .then(
            (result) => {
              dispatchFromHost({ jsonrpc: "2.0", id, result });
            },
            (error: unknown) => {
              dispatchFromHost({
                jsonrpc: "2.0",
                id,
                error: {
                  code: -32000,
                  message:
                    error instanceof Error ? error.message : "Tool failed",
                },
              });
            },
          );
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
    dispatchFromHost,
  };
}

async function flushMicrotasks(count = 30): Promise<void> {
  for (let i = 0; i < count; i++) {
    await Promise.resolve();
  }
}

describe("open-note bootEditorView UI", { tags: ["unit"] }, () => {
  beforeEach(() => {
    vi.useFakeTimers();
    document.head.replaceChildren();
    document.body.replaceChildren();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("automatically syncs edits with only Save, surfaces update failures, and preserves local conflicts", async () => {
    const host = createHostHarness();
    const initialCid =
      "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";

    let remoteState: OpenSessionViewState<NoteModel> = {
      model: {
        title: "Spec Note",
        text: "# Intro\n\nFirst paragraph body.\n\nSecond paragraph body.",
      },
      meta: {
        revision: 0,
        confirmedCid: initialCid,
        dirty: false,
        readOnly: false,
        status: "open",
        target: null,
        pendingDraft: null,
      },
    };

    host.toolHandlers.set("session_state", () => ({
      content: [],
      structuredContent: remoteState,
    }));
    host.toolHandlers.set("update_note", (args) => {
      remoteState = {
        model: {
          title: String(args["title"]),
          text: String(args["text"]),
        },
        meta: {
          ...remoteState.meta,
          revision: remoteState.meta.revision + 1,
          dirty: true,
        },
      };
      return { content: [] };
    });
    host.toolHandlers.set("save", () => {
      const nextCid = "bafy-checkpoint-cid";
      remoteState = {
        ...remoteState,
        meta: {
          ...remoteState.meta,
          confirmedCid: nextCid,
          dirty: false,
        },
      };
      return {
        content: [],
        isError: false,
        structuredContent: {
          status: "saved",
          bundleCid: nextCid,
          revision: remoteState.meta.revision,
          uri: null,
        },
      };
    });

    const root = document.createElement("div");
    document.body.appendChild(root);

    const view = await mountMcpNoteView({
      root,
      document,
      window,
      updateDebounceMs: 20,
      pollIntervalMs: 1500,
    });

    const titleEl = root.querySelector<HTMLInputElement>("#title")!;
    const textEl = root.querySelector<HTMLTextAreaElement>("#text")!;
    const revisionEl = root.querySelector<HTMLElement>("#revision")!;
    const dirtyBadgeEl = root.querySelector<HTMLElement>("#dirty-badge")!;
    const confirmedCidEl = root.querySelector<HTMLElement>("#confirmed-cid")!;
    const saveBtn = root.querySelector<HTMLButtonElement>("#save")!;
    const conflictBannerEl =
      root.querySelector<HTMLElement>("#conflict-banner")!;

    // No Checkpoint / Finish / Cancel buttons exist.
    expect(root.querySelector("#checkpoint")).toBeNull();
    expect(root.querySelector("#finish")).toBeNull();
    expect(root.querySelector("#cancel")).toBeNull();
    expect(root.querySelector("#apply")).toBeNull();

    // Initial state hydrated from bootEditorView.
    expect(titleEl.value).toBe("Spec Note");
    expect(revisionEl.textContent).toBe("rev 0");
    expect(dirtyBadgeEl.textContent).toBe("clean");
    expect(confirmedCidEl.textContent).toContain(initialCid);
    expect(saveBtn.textContent).toBe("Save");
    expect(saveBtn.hidden).toBe(false);

    // Markdown blocks rendered and selectable.
    const paraBtn = root.querySelector<HTMLButtonElement>(
      '.block-item[data-block-kind="paragraph"]',
    )!;
    paraBtn.click();
    expect(
      root
        .querySelector<HTMLButtonElement>(
          '.block-item[data-block-kind="paragraph"]',
        )!
        .getAttribute("aria-pressed"),
    ).toBe("true");

    // Editing immediately marks dirty and updates the shared session.
    titleEl.value = "Updated Title";
    textEl.value = "Updated Body";
    root
      .querySelector<HTMLFormElement>("#note-form")!
      .dispatchEvent(new Event("input", { bubbles: true }));
    expect(view.draft.dirty).toBe(true);
    expect(dirtyBadgeEl.textContent).toBe("dirty");
    await flushMicrotasks();

    expect(revisionEl.textContent).toBe("rev 1");
    expect(dirtyBadgeEl.textContent).toBe("dirty");
    expect(view.draft.dirty).toBe(false);

    // Save Checkpoint advances confirmedCid and clears dirty.
    saveBtn.click();
    await flushMicrotasks();
    expect(dirtyBadgeEl.textContent).toBe("clean");
    expect(confirmedCidEl.textContent).toContain("bafy-checkpoint-cid");
    expect(root.querySelector("#status")!.textContent).toContain(
      "bafy-checkpoint-cid",
    );

    host.toolHandlers.set("update_note", () => ({
      isError: true,
      content: [{ type: "text", text: "Rejected note" }],
    }));
    titleEl.value = "Rejected Draft";
    root
      .querySelector<HTMLFormElement>("#note-form")!
      .dispatchEvent(new Event("input", { bubbles: true }));
    await flushMicrotasks();
    expect(root.querySelector("#status")!.textContent).toContain(
      "Note update failed",
    );
    expect(view.draft.dirty).toBe(true);

    host.toolHandlers.set("update_note", () => {
      throw new Error("Update unavailable");
    });
    titleEl.value = "Local Draft";
    root
      .querySelector<HTMLFormElement>("#note-form")!
      .dispatchEvent(new Event("input", { bubbles: true }));
    await flushMicrotasks();
    expect(root.querySelector("#status")!.textContent).toContain(
      "Update unavailable",
    );
    expect(view.draft.dirty).toBe(true);

    // A failed local update remains recoverable when a remote revision arrives.
    remoteState = {
      model: { title: "Remote v2", text: "Remote body" },
      meta: { ...remoteState.meta, revision: 2, dirty: true },
    };
    host.dispatchFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/session-updated",
      params: {
        sessionId: "s-1",
        eventSeq: 1,
        status: "open",
        revision: 2,
        targetBaseCid: null,
        confirmedCid: "bafy-checkpoint-cid",
        dirty: true,
      },
    });
    await vi.advanceTimersByTimeAsync(25);
    await flushMicrotasks();

    expect(titleEl.value).toBe("Local Draft");
    expect(conflictBannerEl.classList.contains("visible")).toBe(true);

    // Accept remote reloads remote state.
    root.querySelector<HTMLButtonElement>("#conflict-accept-remote")!.click();
    expect(titleEl.value).toBe("Remote v2");
    expect(conflictBannerEl.classList.contains("visible")).toBe(false);

    // Session ended notification transitions view to read-only snapshot.
    host.dispatchFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/session-updated",
      params: {
        sessionId: "s-1",
        eventSeq: 2,
        status: "closed",
        revision: 2,
        targetBaseCid: null,
      },
    });
    await flushMicrotasks();
    expect(saveBtn.disabled).toBe(true);
    expect(titleEl.readOnly).toBe(true);

    view.dispose();
  });

  it("handles Save to Target, CAS conflict overwrite & use-remote, and pendingDraft restore/discard", async () => {
    const host = createHostHarness();
    const targetUri = "ipab://local/demo/memo-doc";
    const initialCid = "bafy-base-cid";
    const remoteCid = "bafy-remote-cid";
    const localCid = "bafy-local-cid";

    let remoteState: OpenSessionViewState<NoteModel> = {
      model: { title: "Target Note", text: "Body" },
      meta: {
        revision: 0,
        confirmedCid: initialCid,
        dirty: false,
        readOnly: false,
        status: "open",
        target: {
          uri: targetUri,
          writable: true,
          baseCid: initialCid,
        },
        pendingDraft: {
          baseCid: initialCid,
          draftCid: "bafy-draft-cid",
          remoteCid: initialCid,
          updatedAt: "2026-12-13T10:00:00.000Z",
        },
      },
    };

    const saveCalls: Array<Record<string, unknown>> = [];
    let shouldConflict = true;

    host.toolHandlers.set("session_state", () => ({
      content: [],
      structuredContent: remoteState,
    }));
    host.toolHandlers.set("restore_draft", () => {
      remoteState = {
        model: { title: "Restored Draft Title", text: "Restored body" },
        meta: {
          ...remoteState.meta,
          revision: 1,
          dirty: true,
          pendingDraft: null,
        },
      };
      return { content: [] };
    });
    host.toolHandlers.set("save", (args) => {
      saveCalls.push(args);
      if (shouldConflict && args["expectCid"] !== remoteCid) {
        return {
          content: [],
          isError: false,
          structuredContent: {
            status: "conflict",
            uri: targetUri,
            baseCid: initialCid,
            localCid,
            remoteCid,
            revision: remoteState.meta.revision,
          },
        };
      }
      shouldConflict = false;
      remoteState = {
        ...remoteState,
        meta: {
          ...remoteState.meta,
          confirmedCid: localCid,
          dirty: false,
          target: {
            uri: targetUri,
            writable: true,
            baseCid: localCid,
          },
        },
      };
      return {
        content: [],
        isError: false,
        structuredContent: {
          status: "saved",
          uri: targetUri,
          bundleCid: localCid,
          revision: remoteState.meta.revision,
        },
      };
    });

    const root = document.createElement("div");
    document.body.appendChild(root);

    const view = await mountMcpNoteView({
      root,
      document,
      window,
    });

    const saveBtn = root.querySelector<HTMLButtonElement>("#save")!;
    const pendingDraftBannerEl = root.querySelector<HTMLElement>(
      "#pending-draft-banner",
    )!;
    const saveConflictBannerEl = root.querySelector<HTMLElement>(
      "#save-conflict-banner",
    )!;

    expect(saveBtn.textContent).toBe("Save");
    expect(pendingDraftBannerEl.classList.contains("visible")).toBe(true);
    expect(pendingDraftBannerEl.textContent).toContain("bafy-draft-cid");

    // Restore pending draft.
    root.querySelector<HTMLButtonElement>("#draft-restore")!.click();
    await flushMicrotasks();
    expect(root.querySelector<HTMLInputElement>("#title")!.value).toBe(
      "Restored Draft Title",
    );
    expect(pendingDraftBannerEl.classList.contains("visible")).toBe(false);
    expect(root.querySelector<HTMLElement>("#dirty-badge")!.textContent).toBe(
      "dirty",
    );

    // Save hits CAS conflict.
    saveBtn.click();
    await flushMicrotasks();
    expect(saveConflictBannerEl.classList.contains("visible")).toBe(true);
    expect(saveConflictBannerEl.textContent).toContain(remoteCid);

    // Click "以远端为基线强制覆盖" -> calls save({ expectCid: remoteCid }).
    root.querySelector<HTMLButtonElement>("#save-conflict-overwrite")!.click();
    await flushMicrotasks();
    expect(saveCalls).toHaveLength(2);
    expect(saveCalls[1]).toEqual({ expectCid: remoteCid });
    expect(saveConflictBannerEl.classList.contains("visible")).toBe(false);
    expect(root.querySelector<HTMLElement>("#dirty-badge")!.textContent).toBe(
      "clean",
    );
    expect(
      root.querySelector<HTMLElement>("#confirmed-cid")!.textContent,
    ).toContain(localCid);

    view.dispose();
  });

  it("classifies session-ended errors and hides Save in read-only mode", async () => {
    expect(isSessionEndedError(new Error("Unknown tool: save"))).toBe(true);
    expect(isSessionEndedError(new Error("Open session is closed"))).toBe(true);
    expect(isSessionEndedError("Open session is aborted")).toBe(true);
    expect(isSessionEndedError(new Error("network timeout"))).toBe(false);
    expect(isSessionEndedError(null)).toBe(false);

    const host = createHostHarness();
    host.toolHandlers.set("session_state", () => ({
      content: [],
      structuredContent: {
        model: { title: "RO Note", text: "# Heading\n\nRead-only body" },
        meta: {
          revision: 0,
          confirmedCid: "bafy-ro",
          dirty: false,
          readOnly: true,
          status: "open",
          target: {
            uri: "ipab://local/demo/ro-note",
            writable: false,
            baseCid: "bafy-ro",
          },
          pendingDraft: {
            baseCid: "bafy-ro-old",
            draftCid: "bafy-ro-draft",
            remoteCid: "bafy-ro",
            updatedAt: "2026-12-13T10:00:00.000Z",
          },
        },
      },
    }));

    const root = document.createElement("div");
    document.body.appendChild(root);
    const view = await mountMcpNoteView({ root, document, window });

    expect(root.querySelector<HTMLElement>("#mode-badge")!.textContent).toBe(
      "read-only",
    );
    expect(
      root.querySelector<HTMLElement>("#target-badge")!.textContent,
    ).toContain("(read-only)");
    expect(
      root.querySelector<HTMLElement>("#pending-draft-message")!.textContent,
    ).toContain("远端已从 bafy-ro-old 更新为 bafy-ro");
    expect(root.querySelector<HTMLButtonElement>("#save")!.hidden).toBe(true);
    expect(root.querySelector<HTMLInputElement>("#title")!.readOnly).toBe(true);
    // Input events in read-only mode are ignored
    root
      .querySelector<HTMLFormElement>("#note-form")!
      .dispatchEvent(new Event("input", { bubbles: true }));

    // Toggle block selection on and back off.
    const blockBtn = () =>
      root.querySelector<HTMLButtonElement>(".block-item")!;
    blockBtn().click();
    expect(blockBtn().getAttribute("aria-pressed")).toBe("true");
    blockBtn().click();
    expect(blockBtn().getAttribute("aria-pressed")).toBe("false");

    view.dispose();
  });

  it("covers form submit, unchanged save, keep-local/dismiss conflict, use-remote save conflict, discard draft, and action errors", async () => {
    const host = createHostHarness();
    const targetUri = "ipab://local/demo/note-extra";
    let remoteState: OpenSessionViewState<NoteModel> = {
      model: { title: "Extra Note", text: "Line 1" },
      meta: {
        revision: 0,
        confirmedCid: "bafy-extra-0",
        dirty: false,
        readOnly: false,
        status: "open",
        target: { uri: targetUri, writable: true, baseCid: "bafy-extra-0" },
        pendingDraft: {
          baseCid: "bafy-extra-0",
          draftCid: "bafy-extra-draft",
          remoteCid: "bafy-extra-0",
          updatedAt: "2026-12-13T10:00:00.000Z",
        },
      },
    };
    let saveMode: "unchanged" | "conflict" | "error" | "ended" = "unchanged";

    host.toolHandlers.set("session_state", () => ({
      content: [],
      structuredContent: remoteState,
    }));
    host.toolHandlers.set("discard_draft", () => {
      remoteState = {
        ...remoteState,
        meta: { ...remoteState.meta, pendingDraft: null },
      };
      return { content: [] };
    });
    host.toolHandlers.set("update_note", (args) => {
      remoteState = {
        model: {
          title: String(args["title"]),
          text: String(args["text"]),
        },
        meta: {
          ...remoteState.meta,
          revision: remoteState.meta.revision + 1,
          dirty: true,
        },
      };
      return { content: [] };
    });
    host.toolHandlers.set("save", () => {
      if (saveMode === "unchanged") {
        return {
          content: [],
          isError: false,
          structuredContent: {
            status: "unchanged",
            bundleCid: "bafy-extra-0",
            revision: remoteState.meta.revision,
          },
        };
      }
      if (saveMode === "conflict") {
        return {
          content: [],
          isError: false,
          structuredContent: {
            status: "conflict",
            uri: targetUri,
            baseCid: "bafy-extra-0",
            localCid: "bafy-local",
            remoteCid: null,
            revision: remoteState.meta.revision,
          },
        };
      }
      if (saveMode === "ended") {
        throw new Error("Open session is closed");
      }
      throw new Error("Save transport failure");
    });

    const root = document.createElement("div");
    document.body.appendChild(root);
    const view = await mountMcpNoteView({
      root,
      document,
      window,
      updateDebounceMs: 20,
    });
    const statusEl = root.querySelector<HTMLElement>("#status")!;
    const formEl = root.querySelector<HTMLFormElement>("#note-form")!;
    const titleEl = root.querySelector<HTMLInputElement>("#title")!;
    const saveBtn = root.querySelector<HTMLButtonElement>("#save")!;

    // 1. Discard pending draft
    root.querySelector<HTMLButtonElement>("#draft-discard")!.click();
    await flushMicrotasks();
    expect(statusEl.textContent).toContain("已丢弃本机未保存草稿");

    // 2. Form submit triggers update_note
    titleEl.value = "Submitted Title";
    formEl.dispatchEvent(new Event("input", { bubbles: true }));
    formEl.dispatchEvent(new Event("submit", { cancelable: true }));
    await flushMicrotasks();
    expect(remoteState.model.title).toBe("Submitted Title");

    // 3. Save while dirty auto-applies draft, and handles "unchanged" result
    titleEl.value = "Dirty Before Save";
    formEl.dispatchEvent(new Event("input", { bubbles: true }));
    saveBtn.click();
    await flushMicrotasks();
    expect(remoteState.model.title).toBe("Dirty Before Save");
    expect(statusEl.textContent).toContain("无变更");

    // 4. Failed local auto-sync + remote update -> conflict -> dismiss, then conflict -> keep local
    let failUpdate = true;
    const origUpdate = host.toolHandlers.get("update_note")!;
    host.toolHandlers.set("update_note", (args) => {
      if (failUpdate) throw new Error("Temporary offline update error");
      return origUpdate(args);
    });
    titleEl.value = "Draft A";
    formEl.dispatchEvent(new Event("input", { bubbles: true }));
    await flushMicrotasks();
    expect(view.draft.dirty).toBe(true);

    remoteState = {
      model: { title: "Remote A", text: "Line 1" },
      meta: { ...remoteState.meta, revision: remoteState.meta.revision + 1 },
    };
    host.dispatchFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/session-updated",
      params: {
        sessionId: "s-extra",
        eventSeq: 1,
        status: "open",
        revision: remoteState.meta.revision,
        targetBaseCid: "bafy-extra-0",
      },
    });
    await vi.advanceTimersByTimeAsync(25);
    await flushMicrotasks();
    // Typing while in conflict state keeps the conflict banner without sending another update
    titleEl.value = "Draft A";
    formEl.dispatchEvent(new Event("input", { bubbles: true }));
    expect(statusEl.textContent).toContain("本地草稿与远端更新冲突");
    root.querySelector<HTMLButtonElement>("#conflict-dismiss")!.click();
    expect(statusEl.textContent).toContain("已保留本地草稿");

    remoteState = {
      model: { title: "Remote B", text: "Line 1" },
      meta: { ...remoteState.meta, revision: remoteState.meta.revision + 1 },
    };
    host.dispatchFromHost({
      jsonrpc: "2.0",
      method: "ui/notifications/session-updated",
      params: {
        sessionId: "s-extra",
        eventSeq: 2,
        status: "open",
        revision: remoteState.meta.revision,
        targetBaseCid: "bafy-extra-0",
      },
    });
    await vi.advanceTimersByTimeAsync(25);
    await flushMicrotasks();
    failUpdate = false;
    root.querySelector<HTMLButtonElement>("#conflict-keep-local")!.click();
    await flushMicrotasks();
    expect(remoteState.model.title).toBe("Draft A");

    // 5. Save conflict -> use remote
    saveMode = "conflict";
    saveBtn.click();
    await flushMicrotasks();
    root.querySelector<HTMLButtonElement>("#save-conflict-use-remote")!.click();
    expect(statusEl.textContent).toContain("保留远端版本");

    // 6. Generic error vs session-ended error in runAction
    saveMode = "error";
    saveBtn.click();
    await flushMicrotasks();
    expect(statusEl.textContent).toContain("Save transport failure");

    saveMode = "ended";
    saveBtn.click();
    await flushMicrotasks();
    expect(statusEl.textContent).toContain("会话已结束");

    view.dispose();
  });

  it("preserves newer typing while updates are pending and waits for every edit before Save", async () => {
    const host = createHostHarness();
    let remoteState: OpenSessionViewState<NoteModel> = {
      model: { title: "Initial", text: "Body" },
      meta: {
        revision: 0,
        confirmedCid: "bafy-base-cid",
        dirty: false,
        readOnly: false,
        status: "open",
        target: null,
        pendingDraft: null,
      },
    };
    const releaseUpdates: Array<() => void> = [];
    const savedModels: NoteModel[] = [];
    host.toolHandlers.set("session_state", () => ({
      content: [],
      structuredContent: remoteState,
    }));
    host.toolHandlers.set(
      "update_note",
      (args) =>
        new Promise((resolve) => {
          releaseUpdates.push(() => {
            remoteState = {
              model: {
                title: String(args["title"]),
                text: String(args["text"]),
              },
              meta: {
                ...remoteState.meta,
                revision: remoteState.meta.revision + 1,
                dirty: true,
              },
            };
            resolve({ content: [] });
          });
        }),
    );
    host.toolHandlers.set("save", () => {
      savedModels.push({ ...remoteState.model });
      return {
        content: [],
        structuredContent: {
          status: "saved",
          bundleCid: "bafy-saved-cid",
          revision: remoteState.meta.revision,
          uri: null,
        },
      };
    });

    const root = document.createElement("div");
    document.body.appendChild(root);
    const view = await mountMcpNoteView({ root, document, window });
    const titleEl = root.querySelector<HTMLInputElement>("#title")!;
    const textEl = root.querySelector<HTMLTextAreaElement>("#text")!;
    const formEl = root.querySelector<HTMLFormElement>("#note-form")!;
    const saveBtn = root.querySelector<HTMLButtonElement>("#save")!;

    titleEl.value = "First edit";
    formEl.dispatchEvent(new Event("input", { bubbles: true }));
    titleEl.value = "Latest edit";
    textEl.value = "Latest body";
    formEl.dispatchEvent(new Event("input", { bubbles: true }));
    await flushMicrotasks();
    expect(releaseUpdates).toHaveLength(1);
    expect(titleEl.readOnly).toBe(false);

    saveBtn.click();
    await flushMicrotasks();
    expect(savedModels).toEqual([]);
    releaseUpdates[0]!();
    await flushMicrotasks();
    expect(releaseUpdates).toHaveLength(2);
    expect(titleEl.value).toBe("Latest edit");
    expect(textEl.value).toBe("Latest body");
    expect(savedModels).toEqual([]);

    releaseUpdates[1]!();
    await flushMicrotasks();
    expect(savedModels).toEqual([
      { title: "Latest edit", text: "Latest body" },
    ]);
    expect(root.querySelector("#revision")!.textContent).toBe("rev 2");
    expect(root.querySelector("#dirty-badge")!.textContent).toBe("clean");
    expect(root.querySelector("#confirmed-cid")!.textContent).toContain(
      "bafy-saved-cid",
    );
    expect(root.querySelector("#conflict-banner")!.classList).not.toContain(
      "visible",
    );
    view.dispose();
  });
});
