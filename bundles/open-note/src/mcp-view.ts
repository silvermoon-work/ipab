import {
  bootEditorView,
  type EditorViewMount,
  type EditorViewRuntime,
  type OpenSaveResult,
  type OpenSessionViewState,
} from "@ipab/open-sdk/editor/view";
import { NoteDraft } from "./browser-state.js";
import { parseMarkdownBlocks, type MarkdownBlock } from "./markdown-blocks.js";
import type { NoteModel } from "./model.js";

export interface MountMcpNoteViewOptions {
  readonly root?: HTMLElement;
  readonly document?: Document;
  readonly window?: Window;
  readonly pollIntervalMs?: number;
  readonly updateDebounceMs?: number;
}

export interface McpNoteViewHandle {
  readonly runtime: EditorViewRuntime<NoteModel>;
  readonly draft: NoteDraft;
  dispose(): void;
}

type SaveConflictState = Extract<OpenSaveResult, { status: "conflict" }>;

const SESSION_ENDED_MESSAGE =
  "会话已结束（可能已由 Agent 或用户关闭），当前视图已切换为只读快照。";

const SESSION_ENDED_PATTERNS: readonly RegExp[] = [
  /tool not found/i,
  /unknown tool/i,
  /session\b.*(?:closed|finished|cancelled|aborted|not found|does not exist)/i,
  /open session is (?:finished|cancelled|closed|aborted)/i,
];

export function isSessionEndedError(error: unknown): boolean {
  const message =
    error instanceof Error
      ? error.message
      : typeof error === "string"
        ? error
        : "";
  if (message.length === 0) return false;
  return SESSION_ENDED_PATTERNS.some((pattern) => pattern.test(message));
}

export function createNoteViewMount(options?: {
  readonly draft?: NoteDraft;
  readonly onReady?: (runtime: EditorViewRuntime<NoteModel>) => void;
}): EditorViewMount<NoteModel, HTMLElement> {
  return (container, runtime) => {
    const doc = container.ownerDocument;
    const draft = options?.draft ?? new NoteDraft();

    container.innerHTML = `<div class="header">
  <h1>Open Note</h1>
  <div class="meta">
    <span class="badge" id="revision">rev 0</span>
    <span class="badge" id="dirty-badge">clean</span>
    <span class="badge" id="mode-badge">read-write</span>
    <span class="badge cid-meta" id="confirmed-cid"></span>
    <span class="badge cid-meta" id="target-badge" hidden></span>
  </div>
</div>
<div class="conflict" id="pending-draft-banner" role="status">
  <div id="pending-draft-message" class="cid-meta"></div>
  <div class="conflict-actions">
    <button type="button" id="draft-restore" class="primary">恢复草稿</button>
    <button type="button" id="draft-discard">丢弃草稿</button>
  </div>
</div>
<div class="conflict" id="conflict-banner" role="alert">
  <div id="conflict-message"></div>
  <div class="conflict-actions">
    <button type="button" id="conflict-keep-local" class="primary">保留本地并强制应用</button>
    <button type="button" id="conflict-accept-remote">放弃本地并重新加载</button>
    <button type="button" id="conflict-dismiss">保留本地草稿</button>
  </div>
</div>
<div class="conflict" id="save-conflict-banner" role="alert">
  <div id="save-conflict-message" class="cid-meta"></div>
  <div class="conflict-actions">
    <button type="button" id="save-conflict-use-remote">使用远端</button>
    <button type="button" id="save-conflict-overwrite" class="primary">以远端为基线强制覆盖</button>
  </div>
</div>
<div class="layout">
  <section class="panel">
    <h2>Markdown 分块视图</h2>
    <div class="blocks" id="blocks"></div>
  </section>
  <section class="panel">
    <h2>编辑草稿</h2>
    <form id="note-form">
      <label for="title">标题</label>
      <input id="title" name="title" type="text">
      <label for="text">正文 (Markdown)</label>
      <textarea id="text" name="text"></textarea>
      <div class="actions">
        <button type="button" id="save" class="primary">Save</button>
      </div>
    </form>
  </section>
</div>
<p class="status" id="status" role="status">已连接共享会话。</p>`;

    const revisionEl = container.querySelector<HTMLElement>("#revision")!;
    const dirtyBadgeEl = container.querySelector<HTMLElement>("#dirty-badge")!;
    const modeBadgeEl = container.querySelector<HTMLElement>("#mode-badge")!;
    const confirmedCidEl =
      container.querySelector<HTMLElement>("#confirmed-cid")!;
    const targetBadgeEl =
      container.querySelector<HTMLElement>("#target-badge")!;
    const pendingDraftBannerEl = container.querySelector<HTMLElement>(
      "#pending-draft-banner",
    )!;
    const pendingDraftMsgEl = container.querySelector<HTMLElement>(
      "#pending-draft-message",
    )!;
    const draftRestoreBtn =
      container.querySelector<HTMLButtonElement>("#draft-restore")!;
    const draftDiscardBtn =
      container.querySelector<HTMLButtonElement>("#draft-discard")!;
    const conflictBannerEl =
      container.querySelector<HTMLElement>("#conflict-banner")!;
    const conflictMsgEl =
      container.querySelector<HTMLElement>("#conflict-message")!;
    const keepLocalBtn = container.querySelector<HTMLButtonElement>(
      "#conflict-keep-local",
    )!;
    const acceptRemoteBtn = container.querySelector<HTMLButtonElement>(
      "#conflict-accept-remote",
    )!;
    const dismissConflictBtn =
      container.querySelector<HTMLButtonElement>("#conflict-dismiss")!;
    const saveConflictBannerEl = container.querySelector<HTMLElement>(
      "#save-conflict-banner",
    )!;
    const saveConflictMsgEl = container.querySelector<HTMLElement>(
      "#save-conflict-message",
    )!;
    const saveConflictUseRemoteBtn = container.querySelector<HTMLButtonElement>(
      "#save-conflict-use-remote",
    )!;
    const saveConflictOverwriteBtn = container.querySelector<HTMLButtonElement>(
      "#save-conflict-overwrite",
    )!;
    const blocksEl = container.querySelector<HTMLElement>("#blocks")!;
    const formEl = container.querySelector<HTMLFormElement>("#note-form")!;
    const titleEl = container.querySelector<HTMLInputElement>("#title")!;
    const textEl = container.querySelector<HTMLTextAreaElement>("#text")!;
    const saveBtn = container.querySelector<HTMLButtonElement>("#save")!;
    const statusEl = container.querySelector<HTMLElement>("#status")!;

    let saveConflict: SaveConflictState | null = null;
    let busy = false;
    let disposed = false;
    let editVersion = 0;
    const pendingModels = new Set<NoteModel>();
    const pendingUpdates = new Set<Promise<void>>();
    let selectedBlockId: string | null = null;
    let currentBlocks: readonly MarkdownBlock[] = [];

    function isTerminated(state: OpenSessionViewState<NoteModel>): boolean {
      return state.meta.status !== "open";
    }

    function renderMeta(state: OpenSessionViewState<NoteModel>): void {
      const { meta } = state;
      revisionEl.textContent = `rev ${String(meta.revision)}`;
      dirtyBadgeEl.textContent = meta.dirty || draft.dirty ? "dirty" : "clean";
      modeBadgeEl.textContent = meta.readOnly ? "read-only" : "read-write";
      confirmedCidEl.textContent = `confirmed: ${meta.confirmedCid}`;

      saveBtn.hidden = meta.readOnly;

      if (meta.target !== null) {
        targetBadgeEl.hidden = false;
        targetBadgeEl.textContent = meta.target.writable
          ? `${meta.target.uri} @ ${meta.target.baseCid}`
          : `${meta.target.uri} @ ${meta.target.baseCid} (read-only)`;
      } else {
        targetBadgeEl.hidden = true;
        targetBadgeEl.textContent = "";
      }

      if (meta.pendingDraft !== null) {
        const pd = meta.pendingDraft;
        const diverged = pd.remoteCid !== pd.baseCid;
        pendingDraftBannerEl.classList.add("visible");
        pendingDraftMsgEl.textContent = diverged
          ? `检测到本机未保存草稿（${pd.draftCid}，更新于 ${pd.updatedAt}），但远端已从 ${pd.baseCid} 更新为 ${pd.remoteCid}。`
          : `检测到本机未保存草稿（${pd.draftCid}，更新于 ${pd.updatedAt}），可恢复继续编辑或丢弃。`;
      } else {
        pendingDraftBannerEl.classList.remove("visible");
        pendingDraftMsgEl.textContent = "";
      }
    }

    function renderSaveConflictBanner(): void {
      if (saveConflict !== null) {
        saveConflictBannerEl.classList.add("visible");
        saveConflictMsgEl.textContent = `保存冲突（${saveConflict.uri}）：基线 ${saveConflict.baseCid}，本地候选 ${saveConflict.localCid}，远端当前 ${saveConflict.remoteCid ?? "无"}。`;
      } else {
        saveConflictBannerEl.classList.remove("visible");
        saveConflictMsgEl.textContent = "";
      }
    }

    function renderConflictBanner(): void {
      if (draft.conflict && draft.remoteRevision !== null) {
        conflictBannerEl.classList.add("visible");
        conflictMsgEl.textContent = `远端已更新至 rev ${String(draft.remoteRevision)}，当前本地未提交草稿已保留。`;
      } else {
        conflictBannerEl.classList.remove("visible");
        conflictMsgEl.textContent = "";
      }
    }

    function updateControlsDisabled(
      state: OpenSessionViewState<NoteModel>,
    ): void {
      const terminated = isTerminated(state);
      const writeDisabled = terminated || state.meta.readOnly || busy;
      saveBtn.disabled = writeDisabled;
      keepLocalBtn.disabled = writeDisabled;
      acceptRemoteBtn.disabled = terminated || busy;
      dismissConflictBtn.disabled = terminated || busy;
      saveConflictUseRemoteBtn.disabled = terminated || busy;
      saveConflictOverwriteBtn.disabled =
        writeDisabled ||
        saveConflict === null ||
        saveConflict.remoteCid === null;
      draftRestoreBtn.disabled =
        writeDisabled || state.meta.pendingDraft === null;
      draftDiscardBtn.disabled =
        terminated || busy || state.meta.pendingDraft === null;
      titleEl.readOnly = terminated || state.meta.readOnly;
      textEl.readOnly = terminated || state.meta.readOnly;
    }

    function renderBlocks(): void {
      currentBlocks = parseMarkdownBlocks(draft.value);
      if (
        selectedBlockId !== null &&
        !currentBlocks.some((block) => block.id === selectedBlockId)
      ) {
        selectedBlockId = null;
      }
      blocksEl.replaceChildren();
      for (const block of currentBlocks) {
        const button = doc.createElement("button");
        button.type = "button";
        button.className = "block-item";
        button.setAttribute("data-block-id", block.id);
        button.setAttribute("data-block-kind", block.kind);
        button.setAttribute(
          "aria-pressed",
          selectedBlockId === block.id ? "true" : "false",
        );

        const kindSpan = doc.createElement("span");
        kindSpan.className = "block-kind";
        kindSpan.textContent = block.kind;

        const labelSpan = doc.createElement("strong");
        labelSpan.textContent = block.label;

        const excerptSpan = doc.createElement("span");
        excerptSpan.className = "block-excerpt";
        excerptSpan.textContent = block.excerpt;

        button.appendChild(kindSpan);
        button.appendChild(labelSpan);
        button.appendChild(excerptSpan);
        button.addEventListener("click", () => {
          selectedBlockId = selectedBlockId === block.id ? null : block.id;
          renderBlocks();
        });
        blocksEl.appendChild(button);
      }
    }

    function syncFormFromDraft(state: OpenSessionViewState<NoteModel>): void {
      titleEl.value = draft.value.title;
      textEl.value = draft.value.text;
      renderMeta(state);
      renderBlocks();
      renderConflictBanner();
      renderSaveConflictBanner();
      updateControlsDisabled(state);
    }

    function applySessionState(state: OpenSessionViewState<NoteModel>): void {
      const ownUpdate = [...pendingModels].some(
        (model) =>
          model.title === state.model.title && model.text === state.model.text,
      );
      const updated =
        !ownUpdate && draft.receive(state.model, state.meta.revision);
      if (updated) {
        syncFormFromDraft(state);
      } else {
        renderMeta(state);
        renderConflictBanner();
        renderSaveConflictBanner();
        updateControlsDisabled(state);
      }
      if (isTerminated(state)) {
        statusEl.textContent = SESSION_ENDED_MESSAGE;
      }
    }

    async function runAction(operation: () => Promise<void>): Promise<void> {
      if (busy || disposed || isTerminated(runtime.current)) return;
      busy = true;
      updateControlsDisabled(runtime.current);
      try {
        await Promise.all(pendingUpdates);
        await operation();
      } catch (error) {
        showError(error);
      } finally {
        busy = false;
        updateControlsDisabled(runtime.current);
      }
    }

    function showError(error: unknown): void {
      if (disposed) return;
      statusEl.textContent = isSessionEndedError(error)
        ? SESSION_ENDED_MESSAGE
        : error instanceof Error
          ? error.message
          : "操作失败";
    }

    async function submitUpdate(): Promise<void> {
      const model = { ...draft.value };
      const version = editVersion;
      pendingModels.add(model);
      try {
        const result = await runtime.apply("update_note", model);
        if (result.isError) throw new Error("Note update failed");
        const next = runtime.current;
        if (disposed || version !== editVersion) return;
        draft.accept(next.model, next.meta.revision);
        syncFormFromDraft(next);
        statusEl.textContent = `未保存更改（rev ${String(next.meta.revision)}），请点击 Save 确认保存。`;
      } finally {
        pendingModels.delete(model);
      }
    }

    async function submitSave(expectCid?: string): Promise<void> {
      if (draft.dirty) {
        await submitUpdate();
      }
      const result = await runtime.save(
        expectCid !== undefined ? { expectCid } : undefined,
      );
      if (result.status === "conflict") {
        saveConflict = result;
        renderSaveConflictBanner();
        updateControlsDisabled(runtime.current);
        statusEl.textContent = `保存冲突：远端已更新为 ${result.remoteCid ?? "未知"}。`;
        return;
      }
      saveConflict = null;
      renderMeta(runtime.current);
      renderSaveConflictBanner();
      updateControlsDisabled(runtime.current);
      if (result.status === "saved") {
        statusEl.textContent = result.uri
          ? `已保存至 ${result.uri}（${result.bundleCid}）。`
          : `已保存（${result.bundleCid}）。`;
      } else {
        statusEl.textContent = `无变更（${result.bundleCid}）。`;
      }
    }

    formEl.addEventListener("input", () => {
      if (busy || disposed || runtime.current.meta.readOnly) return;
      editVersion++;
      draft.edit({ title: titleEl.value, text: textEl.value });
      renderMeta(runtime.current);
      renderBlocks();
      if (draft.conflict) {
        statusEl.textContent =
          "本地草稿与远端更新冲突，请先选择保留本地或重新加载。";
        return;
      }
      statusEl.textContent = "正在同步未保存更改至共享会话。";
      const update = submitUpdate();
      pendingUpdates.add(update);
      void update.then(
        () => pendingUpdates.delete(update),
        (error: unknown) => {
          pendingUpdates.delete(update);
          showError(error);
        },
      );
    });

    formEl.addEventListener("submit", (event) => {
      event.preventDefault();
      void runAction(() => submitSave());
    });

    keepLocalBtn.addEventListener("click", () => {
      void runAction(async () => {
        draft.resolveKeepLocal();
        await submitUpdate();
      });
    });

    acceptRemoteBtn.addEventListener("click", () => {
      if (draft.resolveAcceptRemote()) {
        editVersion++;
        syncFormFromDraft(runtime.current);
        statusEl.textContent = `已放弃本地草稿并重新加载 rev ${String(draft.revision)}。`;
      }
    });

    dismissConflictBtn.addEventListener("click", () => {
      draft.conflict = false;
      renderConflictBanner();
      statusEl.textContent = "已保留本地草稿（未同步远端更新）。";
    });

    saveBtn.addEventListener("click", () => {
      void runAction(() => submitSave());
    });

    saveConflictOverwriteBtn.addEventListener("click", () => {
      const remoteCid = saveConflict?.remoteCid;
      if (remoteCid === null || remoteCid === undefined) return;
      void runAction(() => submitSave(remoteCid));
    });

    saveConflictUseRemoteBtn.addEventListener("click", () => {
      saveConflict = null;
      renderSaveConflictBanner();
      updateControlsDisabled(runtime.current);
      statusEl.textContent = "已放弃本次覆盖保存，保留远端版本。";
    });

    draftRestoreBtn.addEventListener("click", () => {
      void runAction(async () => {
        const result = await runtime.apply("restore_draft", {});
        if (result.isError) throw new Error("Draft restore failed");
        const restored = runtime.current;
        draft.accept(restored.model, restored.meta.revision);
        syncFormFromDraft(restored);
        statusEl.textContent = `已恢复本机草稿（rev ${String(restored.meta.revision)}），请点击 Save 确认保存。`;
      });
    });

    draftDiscardBtn.addEventListener("click", () => {
      void runAction(async () => {
        const result = await runtime.apply("discard_draft", {});
        if (result.isError) throw new Error("Draft discard failed");
        const next = runtime.current;
        renderMeta(next);
        updateControlsDisabled(next);
        statusEl.textContent = "已丢弃本机未保存草稿。";
      });
    });

    const unsubscribe = runtime.subscribe((state) => {
      if (disposed) return;
      applySessionState(state);
    });

    // Hydrate initial state immediately.
    draft.accept(runtime.current.model, runtime.current.meta.revision);
    syncFormFromDraft(runtime.current);
    options?.onReady?.(runtime);

    return () => {
      disposed = true;
      unsubscribe();
    };
  };
}

export const mountNoteView: EditorViewMount<NoteModel, HTMLElement> =
  createNoteViewMount();

export async function mountMcpNoteView(
  options: MountMcpNoteViewOptions = {},
): Promise<McpNoteViewHandle> {
  const doc = options.document ?? document;
  const win = options.window ?? window;
  const root = options.root ?? doc.getElementById("open-note-root") ?? doc.body;
  const draft = new NoteDraft();
  let capturedRuntime: EditorViewRuntime<NoteModel> | undefined;

  const booted = await bootEditorView<NoteModel, HTMLElement>({
    appInfo: { name: "ipab-open-note", version: "0.0.0" },
    container: root,
    window: win,
    document: doc,
    ...(options.updateDebounceMs !== undefined
      ? { debounceMs: options.updateDebounceMs }
      : {}),
    ...(options.pollIntervalMs !== undefined
      ? { fallbackPollIntervalMs: options.pollIntervalMs }
      : {}),
    mount: createNoteViewMount({
      draft,
      onReady(runtime) {
        capturedRuntime = runtime;
      },
    }),
  });

  return {
    runtime: capturedRuntime!,
    draft,
    dispose() {
      booted.dispose();
    },
  };
}

if (
  typeof document !== "undefined" &&
  typeof window !== "undefined" &&
  document.getElementById("open-note-root")
) {
  void mountMcpNoteView().catch((error: unknown) => {
    const status = document.getElementById("status");
    if (status) {
      status.textContent =
        error instanceof Error ? error.message : "Failed to mount Open Note";
    }
  });
}
