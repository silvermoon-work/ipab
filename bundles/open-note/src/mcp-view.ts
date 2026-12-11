import {
  connectMcpAppView,
  subscribeOpenSessionUpdates,
  type McpAppHostContext,
  type McpAppToolCallResult,
  type McpAppViewClient,
  type OpenSessionUpdateSubscription,
} from "@ipab/open-sdk/mcp-apps/view";
import { NoteDraft, type NoteState } from "./browser-state.js";
import { parseMarkdownBlocks, type MarkdownBlock } from "./markdown-blocks.js";

export interface MountMcpNoteViewOptions {
  readonly root?: HTMLElement;
  readonly document?: Document;
  readonly window?: Window;
  readonly pollIntervalMs?: number;
  readonly updateDebounceMs?: number;
  readonly modelContextDebounceMs?: number;
}

export interface McpNoteViewHandle {
  readonly client: McpAppViewClient;
  readonly draft: NoteDraft;
  readonly subscription: OpenSessionUpdateSubscription;
  refresh(): Promise<void>;
  dispose(): void;
}

interface SessionTargetPayload {
  readonly uri: string;
  readonly writable: boolean;
  readonly baseCid: string;
}

interface SessionSnapshotPayload {
  readonly model: NoteState;
  readonly revision: number;
  readonly readOnly: boolean;
  readonly status: string;
  readonly bundleCid: string;
  readonly target: SessionTargetPayload | null;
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

type SaveResponsePayload =
  | {
      readonly status: "saved";
      readonly uri: string;
      readonly bundleCid: string;
      readonly previousCid?: string;
      readonly revision: number;
    }
  | {
      readonly status: "unchanged";
      readonly uri: string;
      readonly bundleCid: string;
      readonly revision: number;
    }
  | {
      readonly status: "conflict";
      readonly uri: string;
      readonly baseCid: string;
      readonly localCid: string;
      readonly remoteCid: string | null;
      readonly revision: number;
    };

type SaveConflictState = Extract<SaveResponsePayload, { status: "conflict" }>;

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

function parseTarget(value: unknown): SessionTargetPayload | null {
  if (!isRecord(value)) return null;
  if (
    typeof value["uri"] !== "string" ||
    typeof value["writable"] !== "boolean" ||
    typeof value["baseCid"] !== "string"
  ) {
    return null;
  }
  return {
    uri: value["uri"],
    writable: value["writable"],
    baseCid: value["baseCid"],
  };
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
    target: parseTarget(payload["target"]),
  };
}

function parseSaveResponse(
  result: McpAppToolCallResult,
): SaveResponsePayload | null {
  const payload = extractStructuredPayload(result);
  if (!payload) return null;
  const status = payload["status"];
  const uri = payload["uri"];
  const revision = payload["revision"];
  if (typeof uri !== "string" || typeof revision !== "number") {
    return null;
  }
  if (status === "saved" && typeof payload["bundleCid"] === "string") {
    return {
      status: "saved",
      uri,
      bundleCid: payload["bundleCid"],
      ...(typeof payload["previousCid"] === "string"
        ? { previousCid: payload["previousCid"] }
        : {}),
      revision,
    };
  }
  if (status === "unchanged" && typeof payload["bundleCid"] === "string") {
    return {
      status: "unchanged",
      uri,
      bundleCid: payload["bundleCid"],
      revision,
    };
  }
  if (
    status === "conflict" &&
    typeof payload["baseCid"] === "string" &&
    typeof payload["localCid"] === "string" &&
    (typeof payload["remoteCid"] === "string" || payload["remoteCid"] === null)
  ) {
    return {
      status: "conflict",
      uri,
      baseCid: payload["baseCid"],
      localCid: payload["localCid"],
      remoteCid: payload["remoteCid"],
      revision,
    };
  }
  return null;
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
    <span class="badge cid-meta" id="target-badge" hidden></span>
    <button type="button" id="refresh">刷新</button>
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
    <button type="button" id="save-conflict-overwrite" class="primary">以远端为基线覆盖保存</button>
    <button type="button" id="save-conflict-dismiss">放弃</button>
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
        <button type="button" id="apply" class="primary">Apply</button>
        <button type="button" id="save" hidden>Save</button>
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
  const targetBadgeEl = root.querySelector<HTMLElement>("#target-badge")!;
  const refreshBtn = root.querySelector<HTMLButtonElement>("#refresh")!;
  const conflictBannerEl = root.querySelector<HTMLElement>("#conflict-banner")!;
  const conflictMsgEl = root.querySelector<HTMLElement>("#conflict-message")!;
  const keepLocalBtn = root.querySelector<HTMLButtonElement>(
    "#conflict-keep-local",
  )!;
  const acceptRemoteBtn = root.querySelector<HTMLButtonElement>(
    "#conflict-accept-remote",
  )!;
  const dismissConflictBtn =
    root.querySelector<HTMLButtonElement>("#conflict-dismiss")!;
  const saveConflictBannerEl = root.querySelector<HTMLElement>(
    "#save-conflict-banner",
  )!;
  const saveConflictMsgEl = root.querySelector<HTMLElement>(
    "#save-conflict-message",
  )!;
  const saveConflictOverwriteBtn = root.querySelector<HTMLButtonElement>(
    "#save-conflict-overwrite",
  )!;
  const saveConflictDismissBtn = root.querySelector<HTMLButtonElement>(
    "#save-conflict-dismiss",
  )!;
  const blocksEl = root.querySelector<HTMLElement>("#blocks")!;
  const formEl = root.querySelector<HTMLFormElement>("#note-form")!;
  const titleEl = root.querySelector<HTMLInputElement>("#title")!;
  const textEl = root.querySelector<HTMLTextAreaElement>("#text")!;
  const applyBtn = root.querySelector<HTMLButtonElement>("#apply")!;
  const saveBtn = root.querySelector<HTMLButtonElement>("#save")!;
  const checkpointBtn = root.querySelector<HTMLButtonElement>("#checkpoint")!;
  const finishBtn = root.querySelector<HTMLButtonElement>("#finish")!;
  const cancelBtn = root.querySelector<HTMLButtonElement>("#cancel")!;
  const statusEl = root.querySelector<HTMLElement>("#status")!;

  const draft = new NoteDraft();
  let bundleCid = "unknown";
  let target: SessionTargetPayload | null = null;
  let saveConflict: SaveConflictState | null = null;
  let readOnly = false;
  let terminated = false;
  let busy = false;
  let selectedBlockId: string | null = null;
  let currentBlocks: readonly MarkdownBlock[] = [];
  const runtime: {
    client?: McpAppViewClient;
    subscription?: OpenSessionUpdateSubscription;
  } = {};

  function renderTargetState(): void {
    const canSaveTarget = !readOnly && target?.writable === true;
    saveBtn.hidden = !canSaveTarget;
    if (target !== null) {
      targetBadgeEl.hidden = false;
      targetBadgeEl.textContent = target.writable
        ? `${target.uri} @ ${target.baseCid}`
        : `${target.uri} @ ${target.baseCid} (read-only)`;
    } else {
      targetBadgeEl.hidden = true;
      targetBadgeEl.textContent = "";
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

  function updateControlsDisabled(): void {
    const writeDisabled = terminated || readOnly || busy;
    const canSaveTarget = !readOnly && target?.writable === true;
    applyBtn.disabled = writeDisabled;
    saveBtn.disabled = writeDisabled || !canSaveTarget;
    checkpointBtn.disabled = writeDisabled;
    finishBtn.disabled = writeDisabled;
    cancelBtn.disabled = writeDisabled;
    keepLocalBtn.disabled = writeDisabled;
    acceptRemoteBtn.disabled = terminated || busy;
    dismissConflictBtn.disabled = terminated || busy;
    saveConflictOverwriteBtn.disabled =
      writeDisabled || saveConflict === null || saveConflict.remoteCid === null;
    saveConflictDismissBtn.disabled = terminated || busy;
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
    renderTargetState();
    renderBlocks();
    renderConflictBanner();
    renderSaveConflictBanner();
    updateControlsDisabled();
  }

  function applySnapshot(snapshot: SessionSnapshotPayload): void {
    bundleCid = snapshot.bundleCid;
    readOnly = snapshot.readOnly;
    target = snapshot.target;
    runtime.subscription?.syncState({
      revision: snapshot.revision,
      targetBaseCid: snapshot.target?.baseCid ?? null,
    });
    if (snapshot.status !== "open") {
      terminated = true;
      runtime.subscription?.unsubscribe();
    }
    const updated = draft.receive(snapshot.model, snapshot.revision);
    if (updated) {
      syncFormFromDraft();
      statusEl.textContent = `已同步至 rev ${String(draft.revision)}。`;
    } else {
      modeBadgeEl.textContent = readOnly ? "read-only" : "read-write";
      renderTargetState();
      renderConflictBanner();
      renderSaveConflictBanner();
      updateControlsDisabled();
    }
  }

  function handleSessionEnded(): void {
    terminated = true;
    runtime.subscription?.unsubscribe();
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
      runtime.subscription?.unsubscribe();
    },
  });
  runtime.client = client;

  applyTheme(doc, client.hostContext);

  const subscription = subscribeOpenSessionUpdates(client, {
    window: win,
    debounceMs: options.updateDebounceMs ?? 50,
    fallbackPollIntervalMs: options.pollIntervalMs ?? 1500,
    isDirty: () => draft.dirty,
    async fetchState() {
      const result = await client.callTool("session_state", {});
      if (result.isError === true) {
        throw new Error(extractToolErrorMessage(result, "session_state"));
      }
      return result;
    },
    onRemoteUpdate(result) {
      const snapshot = parseSessionSnapshot(result);
      if (snapshot) {
        applySnapshot(snapshot);
      }
    },
    onDirtyRemoteUpdate(result) {
      const snapshot = parseSessionSnapshot(result);
      if (snapshot) {
        applySnapshot(snapshot);
      }
    },
    onSessionEnded() {
      handleSessionEnded();
    },
    onError: handlePollError,
  });
  runtime.subscription = subscription;

  async function submitUpdate(force: boolean): Promise<boolean> {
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
      return false;
    }
    draft.accept(parsed.model, parsed.revision);
    subscription.syncState({
      revision: parsed.revision,
      targetBaseCid: target?.baseCid ?? null,
    });
    syncFormFromDraft();
    statusEl.textContent = `已应用至共享会话（rev ${String(parsed.revision)}）。`;
    return true;
  }

  async function submitSave(expectCid?: string): Promise<void> {
    if (draft.dirty) {
      const applied = await submitUpdate(false);
      if (!applied) return;
    }
    const args: Record<string, unknown> =
      expectCid !== undefined ? { expectCid } : {};
    const raw = await client.callTool("save", args);
    assertToolSucceeded(raw, "save");
    const parsed = parseSaveResponse(raw);
    if (!parsed) {
      throw new Error("Invalid save response");
    }
    if (parsed.status === "conflict") {
      saveConflict = parsed;
      renderSaveConflictBanner();
      updateControlsDisabled();
      statusEl.textContent = `保存冲突：远端已更新为 ${parsed.remoteCid ?? "未知"}。`;
      return;
    }
    saveConflict = null;
    target = {
      uri: parsed.uri,
      writable: target?.writable ?? true,
      baseCid: parsed.bundleCid,
    };
    subscription.syncState({
      revision: parsed.revision,
      targetBaseCid: parsed.bundleCid,
    });
    renderTargetState();
    renderSaveConflictBanner();
    updateControlsDisabled();
    statusEl.textContent =
      parsed.status === "saved"
        ? `已保存至 ${parsed.uri}（${parsed.bundleCid}）。`
        : `目标无变更（${parsed.bundleCid}）。`;
  }

  formEl.addEventListener("input", () => {
    draft.edit({ title: titleEl.value, text: textEl.value });
    renderBlocks();
    statusEl.textContent = "本地未提交草稿（尚未同步至 Agent）。";
  });

  formEl.addEventListener("submit", (event) => {
    event.preventDefault();
    void runAction(async () => {
      await submitUpdate(false);
    });
  });

  applyBtn.addEventListener("click", () => {
    void runAction(async () => {
      await submitUpdate(false);
    });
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

  saveConflictDismissBtn.addEventListener("click", () => {
    saveConflict = null;
    renderSaveConflictBanner();
    updateControlsDisabled();
    statusEl.textContent = "已取消本次保存冲突处理，可继续编辑。";
  });

  refreshBtn.addEventListener("click", () => {
    void runAction(async () => {
      await subscription.refresh();
    });
  });

  checkpointBtn.addEventListener("click", () => {
    void runAction(async () => {
      if (draft.dirty) {
        const applied = await submitUpdate(false);
        if (!applied) return;
      }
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
      if (draft.dirty) {
        const applied = await submitUpdate(false);
        if (!applied) return;
      }
      const result = await client.callTool("finish", {});
      assertToolSucceeded(result, "finish");
      terminated = true;
      subscription.unsubscribe();
      statusEl.textContent = "会话已完成并保存最终 Bundle。";
    });
  });

  cancelBtn.addEventListener("click", () => {
    void runAction(async () => {
      const result = await client.callTool("cancel", {});
      assertToolSucceeded(result, "cancel");
      terminated = true;
      subscription.unsubscribe();
      statusEl.textContent = "会话已取消。";
    });
  });

  statusEl.textContent = "已连接共享会话。";
  renderTargetState();
  renderSaveConflictBanner();
  updateControlsDisabled();

  return {
    client,
    draft,
    subscription,
    refresh: () => subscription.refresh(),
    dispose() {
      terminated = true;
      subscription.unsubscribe();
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
