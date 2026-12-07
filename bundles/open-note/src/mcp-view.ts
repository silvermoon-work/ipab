import {
  connectMcpAppView,
  type McpAppHostContext,
  type McpAppPoller,
  type McpAppToolCallResult,
  type McpAppViewClient,
} from "@ipab/open-sdk/mcp-apps/view";
import { NoteDraft, type NoteState } from "./browser-state.js";
import { parseMarkdownBlocks, type MarkdownBlock } from "./markdown-blocks.js";

export interface MountMcpNoteViewOptions {
  readonly root?: HTMLElement;
  readonly document?: Document;
  readonly window?: Window;
  readonly pollIntervalMs?: number;
  readonly modelContextDebounceMs?: number;
}

export interface McpNoteViewHandle {
  readonly client: McpAppViewClient;
  readonly draft: NoteDraft;
  readonly poller: McpAppPoller;
  refresh(): Promise<void>;
  dispose(): void;
}

interface SessionSnapshotPayload {
  readonly model: NoteState;
  readonly revision: number;
  readonly readOnly: boolean;
  readonly status: string;
  readonly bundleCid: string;
}

type UpdateResponsePayload =
  | {
      readonly status: "updated";
      readonly model: NoteState;
      readonly revision: number;
    }
  | {
      readonly status: "conflict";
      readonly model: NoteState;
      readonly revision: number;
      readonly expectedRevision: number;
    };

const SESSION_ENDED_MESSAGE =
  "会话已结束（可能已由 Agent 完成或关闭），当前视图已切换为只读快照。";

const SESSION_ENDED_PATTERNS: readonly RegExp[] = [
  /tool not found/i,
  /unknown tool/i,
  /session\b.*(?:closed|finished|cancelled|not found|does not exist)/i,
  /open session is (?:finished|cancelled|closed)/i,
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function parseNoteState(value: unknown): NoteState | null {
  if (!isRecord(value)) return null;
  if (typeof value["title"] !== "string" || typeof value["text"] !== "string") {
    return null;
  }
  return { title: value["title"], text: value["text"] };
}

function extractStructuredPayload(
  result: Record<string, unknown>,
): Record<string, unknown> | null {
  if (isRecord(result["structuredContent"])) {
    return result["structuredContent"];
  }
  const content = result["content"];
  if (Array.isArray(content)) {
    for (const item of content) {
      if (isRecord(item) && typeof item["text"] === "string") {
        try {
          const parsed: unknown = JSON.parse(item["text"]);
          if (isRecord(parsed)) return parsed;
        } catch {
          // Plain-text fallback content is not JSON.
        }
      }
    }
  }
  return null;
}

function extractToolErrorMessage(
  result: McpAppToolCallResult,
  toolName: string,
): string {
  const parts: string[] = [];
  if (Array.isArray(result.content)) {
    for (const item of result.content) {
      if (isRecord(item) && typeof item["text"] === "string") {
        const trimmed = item["text"].trim();
        if (trimmed.length > 0) {
          parts.push(trimmed);
        }
      }
    }
  }
  return parts.length > 0 ? parts.join("\n") : `${toolName} failed`;
}

function assertToolSucceeded(
  result: McpAppToolCallResult,
  toolName: string,
): void {
  if (result.isError === true) {
    throw new Error(extractToolErrorMessage(result, toolName));
  }
}

function parseSessionSnapshot(
  result: Record<string, unknown>,
): SessionSnapshotPayload | null {
  const payload = extractStructuredPayload(result);
  if (!payload) return null;
  const model = parseNoteState(payload["model"]);
  const revision = payload["revision"];
  if (!model || typeof revision !== "number") return null;
  const bundle = isRecord(payload["bundle"]) ? payload["bundle"] : null;
  const bundleCid =
    bundle && typeof bundle["cid"] === "string" ? bundle["cid"] : "unknown";
  return {
    model,
    revision,
    readOnly: payload["readOnly"] === true,
    status: typeof payload["status"] === "string" ? payload["status"] : "open",
    bundleCid,
  };
}

function parseUpdateResponse(
  result: McpAppToolCallResult,
): UpdateResponsePayload | null {
  const payload = extractStructuredPayload(result);
  if (!payload) return null;
  const model = parseNoteState(payload["model"]);
  const revision = payload["revision"];
  if (!model || typeof revision !== "number") return null;
  if (payload["status"] === "updated") {
    return { status: "updated", model, revision };
  }
  if (
    payload["status"] === "conflict" &&
    typeof payload["expectedRevision"] === "number"
  ) {
    return {
      status: "conflict",
      model,
      revision,
      expectedRevision: payload["expectedRevision"],
    };
  }
  return null;
}

export function formatFocusContext(params: {
  readonly bundleCid: string;
  readonly revision: number;
  readonly readOnly: boolean;
  readonly block: MarkdownBlock | null;
  readonly fallbackTitle: string;
}): string {
  const selectionId = params.block ? params.block.id : "none";
  const selectionKind = params.block ? params.block.kind : "view";
  const selectionLabel = params.block ? params.block.label : "Full note";
  const excerpt = params.block
    ? params.block.excerpt
    : params.fallbackTitle.trim() || "(Untitled)";
  return [
    "[IPAB Focus Context]",
    "app: ipab-open-note",
    `bundleCid: ${params.bundleCid}`,
    `revision: ${String(params.revision)}`,
    `readOnly: ${String(params.readOnly)}`,
    `selectionId: ${selectionId}`,
    `selectionKind: ${selectionKind}`,
    `selectionLabel: ${selectionLabel}`,
    `excerpt:\n${excerpt}`,
  ].join("\n");
}

function applyTheme(doc: Document, context: McpAppHostContext): void {
  if (typeof context.theme === "string" && context.theme.length > 0) {
    doc.documentElement.setAttribute("data-theme", context.theme);
  }
}

export async function mountMcpNoteView(
  options: MountMcpNoteViewOptions = {},
): Promise<McpNoteViewHandle> {
  const doc = options.document ?? document;
  const win = options.window ?? window;
  const root = options.root ?? doc.getElementById("open-note-root") ?? doc.body;

  root.innerHTML = `<div class="header">
  <h1>Open Note</h1>
  <div class="meta">
    <span class="badge" id="revision">rev -</span>
    <span class="badge" id="mode-badge">read-write</span>
    <button type="button" id="refresh">刷新</button>
  </div>
</div>
<div class="conflict" id="conflict-banner" role="alert">
  <div id="conflict-message"></div>
  <div class="conflict-actions">
    <button type="button" id="conflict-keep-local" class="primary">保留本地并强制应用</button>
    <button type="button" id="conflict-accept-remote">放弃本地并重新加载</button>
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
        <button type="submit" id="apply" class="primary">Apply</button>
        <button type="button" id="checkpoint">Checkpoint</button>
        <button type="button" id="finish">Finish</button>
        <button type="button" id="cancel">Cancel</button>
      </div>
    </form>
  </section>
</div>
<p class="status" id="status" role="status">Connecting…</p>`;

  const revisionEl = root.querySelector<HTMLElement>("#revision")!;
  const modeBadgeEl = root.querySelector<HTMLElement>("#mode-badge")!;
  const refreshBtn = root.querySelector<HTMLButtonElement>("#refresh")!;
  const conflictBannerEl = root.querySelector<HTMLElement>("#conflict-banner")!;
  const conflictMsgEl = root.querySelector<HTMLElement>("#conflict-message")!;
  const keepLocalBtn = root.querySelector<HTMLButtonElement>(
    "#conflict-keep-local",
  )!;
  const acceptRemoteBtn = root.querySelector<HTMLButtonElement>(
    "#conflict-accept-remote",
  )!;
  const blocksEl = root.querySelector<HTMLElement>("#blocks")!;
  const formEl = root.querySelector<HTMLFormElement>("#note-form")!;
  const titleEl = root.querySelector<HTMLInputElement>("#title")!;
  const textEl = root.querySelector<HTMLTextAreaElement>("#text")!;
  const applyBtn = root.querySelector<HTMLButtonElement>("#apply")!;
  const checkpointBtn = root.querySelector<HTMLButtonElement>("#checkpoint")!;
  const finishBtn = root.querySelector<HTMLButtonElement>("#finish")!;
  const cancelBtn = root.querySelector<HTMLButtonElement>("#cancel")!;
  const statusEl = root.querySelector<HTMLElement>("#status")!;

  const draft = new NoteDraft();
  let bundleCid = "unknown";
  let readOnly = false;
  let terminated = false;
  let busy = false;
  let selectedBlockId: string | null = null;
  let currentBlocks: readonly MarkdownBlock[] = [];
  const runtime: {
    client?: McpAppViewClient;
    poller?: McpAppPoller;
  } = {};

  function updateControlsDisabled(): void {
    const writeDisabled = terminated || readOnly || busy;
    applyBtn.disabled = writeDisabled;
    checkpointBtn.disabled = writeDisabled;
    finishBtn.disabled = writeDisabled;
    cancelBtn.disabled = writeDisabled;
    keepLocalBtn.disabled = writeDisabled;
    acceptRemoteBtn.disabled = terminated || busy;
    refreshBtn.disabled = terminated || busy;
    titleEl.readOnly = terminated || readOnly;
    textEl.readOnly = terminated || readOnly;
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

  function syncFocusContext(block: MarkdownBlock | null): void {
    if (!runtime.client || runtime.client.closed) return;
    const text = formatFocusContext({
      bundleCid,
      revision: Math.max(0, draft.revision),
      readOnly,
      block,
      fallbackTitle: draft.value.title,
    });
    void runtime.client
      .scheduleModelContext({ content: [{ type: "text", text }] })
      .catch(() => {
        // Ignore teardown or host rejection for optional focus updates.
      });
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
        const selected =
          selectedBlockId === null
            ? null
            : (currentBlocks.find((item) => item.id === selectedBlockId) ??
              null);
        syncFocusContext(selected);
      });
      blocksEl.appendChild(button);
    }
  }

  function syncFormFromDraft(): void {
    titleEl.value = draft.value.title;
    textEl.value = draft.value.text;
    revisionEl.textContent = `rev ${String(draft.revision)}`;
    modeBadgeEl.textContent = readOnly ? "read-only" : "read-write";
    renderBlocks();
    renderConflictBanner();
    updateControlsDisabled();
  }

  function applySnapshot(snapshot: SessionSnapshotPayload): void {
    bundleCid = snapshot.bundleCid;
    readOnly = snapshot.readOnly;
    if (snapshot.status !== "open") {
      terminated = true;
      runtime.poller?.stop();
    }
    const updated = draft.receive(snapshot.model, snapshot.revision);
    if (updated) {
      syncFormFromDraft();
      statusEl.textContent = `已同步至 rev ${String(draft.revision)}。`;
    } else {
      modeBadgeEl.textContent = readOnly ? "read-only" : "read-write";
      renderConflictBanner();
      updateControlsDisabled();
    }
  }

  function handleSessionEnded(): void {
    terminated = true;
    runtime.poller?.stop();
    updateControlsDisabled();
    statusEl.textContent = SESSION_ENDED_MESSAGE;
  }

  function handlePollError(error: unknown): void {
    if (isSessionEndedError(error)) {
      handleSessionEnded();
      return;
    }
    statusEl.textContent = error instanceof Error ? error.message : "刷新失败";
  }

  async function runAction(operation: () => Promise<void>): Promise<void> {
    if (busy || terminated) return;
    busy = true;
    updateControlsDisabled();
    try {
      await operation();
    } catch (error) {
      if (isSessionEndedError(error)) {
        handleSessionEnded();
      } else {
        statusEl.textContent =
          error instanceof Error ? error.message : "操作失败";
      }
    } finally {
      busy = false;
      updateControlsDisabled();
    }
  }

  const client = await connectMcpAppView({
    appInfo: { name: "ipab-open-note", version: "0.0.0" },
    window: win,
    document: doc,
    ...(options.modelContextDebounceMs !== undefined
      ? { modelContextDebounceMs: options.modelContextDebounceMs }
      : {}),
    onToolResult(params) {
      const snapshot = parseSessionSnapshot(params);
      if (snapshot) {
        applySnapshot(snapshot);
      }
    },
    onHostContextChanged(context) {
      applyTheme(doc, context);
    },
    onTeardown() {
      terminated = true;
      runtime.poller?.stop();
    },
  });
  runtime.client = client;

  applyTheme(doc, client.hostContext);

  const poller = client.startPolling({
    intervalMs: options.pollIntervalMs ?? 1500,
    toolName: "session_state",
    onData(result) {
      if (result.isError === true) {
        handlePollError(
          new Error(extractToolErrorMessage(result, "session_state")),
        );
        return;
      }
      const snapshot = parseSessionSnapshot(result);
      if (snapshot) {
        applySnapshot(snapshot);
      }
    },
    onError: handlePollError,
  });
  runtime.poller = poller;

  async function submitUpdate(force: boolean): Promise<void> {
    const payload: Record<string, unknown> = {
      title: draft.value.title,
      text: draft.value.text,
      expectedRevision: Math.max(0, draft.revision),
    };
    if (force) {
      payload["force"] = true;
    }
    const raw = await client.callTool("update_note", payload);
    assertToolSucceeded(raw, "update_note");
    const parsed = parseUpdateResponse(raw);
    if (!parsed) {
      throw new Error("Invalid update_note response");
    }
    if (parsed.status === "conflict") {
      draft.markConflict(parsed.model, parsed.revision);
      renderConflictBanner();
      statusEl.textContent = `提交冲突：服务端已更新至 rev ${String(parsed.revision)}。`;
      return;
    }
    draft.accept(parsed.model, parsed.revision);
    syncFormFromDraft();
    statusEl.textContent = `已应用至共享会话（rev ${String(parsed.revision)}）。`;
  }

  formEl.addEventListener("input", () => {
    draft.edit({ title: titleEl.value, text: textEl.value });
    renderBlocks();
    statusEl.textContent = "本地未提交草稿（尚未同步至 Agent）。";
  });

  formEl.addEventListener("submit", (event) => {
    event.preventDefault();
    void runAction(() => submitUpdate(false));
  });

  keepLocalBtn.addEventListener("click", () => {
    void runAction(async () => {
      draft.resolveKeepLocal();
      await submitUpdate(true);
    });
  });

  acceptRemoteBtn.addEventListener("click", () => {
    if (draft.resolveAcceptRemote()) {
      syncFormFromDraft();
      statusEl.textContent = `已放弃本地草稿并重新加载 rev ${String(draft.revision)}。`;
    }
  });

  refreshBtn.addEventListener("click", () => {
    void runAction(async () => {
      await poller.refresh();
    });
  });

  checkpointBtn.addEventListener("click", () => {
    void runAction(async () => {
      const result = await client.callTool("checkpoint", {});
      assertToolSucceeded(result, "checkpoint");
      const payload = extractStructuredPayload(result);
      const cid =
        payload && typeof payload["bundleCid"] === "string"
          ? payload["bundleCid"]
          : "saved";
      statusEl.textContent = `Checkpoint 已保存：${cid}`;
    });
  });

  finishBtn.addEventListener("click", () => {
    void runAction(async () => {
      const result = await client.callTool("finish", {});
      assertToolSucceeded(result, "finish");
      terminated = true;
      poller.stop();
      statusEl.textContent = "会话已完成并保存最终 Bundle。";
    });
  });

  cancelBtn.addEventListener("click", () => {
    void runAction(async () => {
      const result = await client.callTool("cancel", {});
      assertToolSucceeded(result, "cancel");
      terminated = true;
      poller.stop();
      statusEl.textContent = "会话已取消。";
    });
  });

  statusEl.textContent = "已连接共享会话。";
  updateControlsDisabled();

  return {
    client,
    draft,
    poller,
    refresh: () => poller.refresh(),
    dispose() {
      terminated = true;
      poller.stop();
      client.close();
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
