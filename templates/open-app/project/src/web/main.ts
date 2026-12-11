import {
  connectMcpAppView,
  type McpAppHostContext,
} from "@ipab/open-sdk/mcp-apps/view";
import {
  sessionStateSchema,
  type SessionStatePayload,
} from "../shared/model.js";

const titleInput = document.querySelector<HTMLInputElement>("#doc-title");
const textInput = document.querySelector<HTMLTextAreaElement>("#doc-text");
const metaEl = document.querySelector<HTMLElement>("#session-meta");
const statusEl = document.querySelector<HTMLElement>("#status");
const applyBtn = document.querySelector<HTMLButtonElement>("#apply-btn");
const checkpointBtn =
  document.querySelector<HTMLButtonElement>("#checkpoint-btn");
const finishBtn = document.querySelector<HTMLButtonElement>("#finish-btn");
const cancelBtn = document.querySelector<HTMLButtonElement>("#cancel-btn");

let currentState: SessionStatePayload | null = null;
let busy = false;

function applyTheme(context: McpAppHostContext): void {
  if (context.theme === "dark" || context.theme === "light") {
    document.documentElement.dataset["theme"] = context.theme;
  }
}

function setControls(): void {
  const editable =
    !busy &&
    currentState !== null &&
    !currentState.readOnly &&
    currentState.status === "open";
  if (titleInput) titleInput.disabled = !editable;
  if (textInput) textInput.disabled = !editable;
  if (applyBtn) applyBtn.disabled = !editable;
  if (checkpointBtn) checkpointBtn.disabled = !editable;
  if (finishBtn) finishBtn.disabled = !editable;
  if (cancelBtn) cancelBtn.disabled = !editable;
}

function renderState(structured: unknown): void {
  const parsed = sessionStateSchema.safeParse(structured);
  if (!parsed.success) return;
  currentState = parsed.data;
  if (titleInput) titleInput.value = parsed.data.model.title;
  if (textInput) textInput.value = parsed.data.model.text;
  if (metaEl) {
    const mode = parsed.data.readOnly ? "read-only" : "editable";
    metaEl.textContent = `Rev ${String(parsed.data.revision)} · ${parsed.data.status} · ${mode}`;
  }
  setControls();
}

void (async () => {
  if (
    !titleInput ||
    !textInput ||
    !metaEl ||
    !statusEl ||
    !applyBtn ||
    !checkpointBtn ||
    !finishBtn ||
    !cancelBtn
  ) {
    return;
  }

  const view = await connectMcpAppView({
    appInfo: { name: "open-app-view", version: "0.1.0" },
    onHostContextChanged(context) {
      applyTheme(context);
    },
    onToolResult(params) {
      renderState(params["structuredContent"]);
    },
  });

  applyTheme(view.hostContext);

  const refresh = async () => {
    const res = await view.callTool("session_state", {});
    renderState(res.structuredContent);
    statusEl.textContent = "Ready.";
  };

  await refresh();

  const runAction = (label: string, action: () => Promise<void>) => {
    busy = true;
    setControls();
    statusEl.textContent = `${label}...`;
    void action()
      .catch((error: unknown) => {
        statusEl.textContent =
          error instanceof Error ? error.message : `${label} failed.`;
      })
      .finally(() => {
        busy = false;
        setControls();
      });
  };

  applyBtn.addEventListener("click", () => {
    runAction("Applying changes", async () => {
      const res = await view.callTool("update_document", {
        title: titleInput.value,
        text: textInput.value,
      });
      renderState(res.structuredContent);
      if (res.structuredContent) {
        void view
          .scheduleModelContext({
            content: [
              { type: "text", text: JSON.stringify(res.structuredContent) },
            ],
            structuredContent: res.structuredContent,
          })
          .catch(() => {});
      }
      statusEl.textContent = "Document updated.";
    });
  });

  checkpointBtn.addEventListener("click", () => {
    runAction("Creating checkpoint", async () => {
      const res = await view.callTool("checkpoint", {});
      const cid =
        typeof res.structuredContent?.["bundleCid"] === "string"
          ? res.structuredContent["bundleCid"]
          : "";
      statusEl.textContent = cid
        ? `Checkpoint saved: ${cid}`
        : "Checkpoint saved.";
    });
  });

  finishBtn.addEventListener("click", () => {
    runAction("Finishing session", async () => {
      const res = await view.callTool("finish", {});
      if (currentState) {
        currentState = { ...currentState, status: "finished" };
      }
      const cid =
        typeof res.structuredContent?.["bundleCid"] === "string"
          ? res.structuredContent["bundleCid"]
          : "";
      statusEl.textContent = cid
        ? `Session finished: ${cid}`
        : "Session finished.";
    });
  });

  cancelBtn.addEventListener("click", () => {
    runAction("Cancelling session", async () => {
      await view.callTool("cancel", {});
      if (currentState) {
        currentState = { ...currentState, status: "cancelled" };
      }
      statusEl.textContent = "Session cancelled.";
    });
  });

  window.addEventListener(
    "pagehide",
    () => {
      view.close();
    },
    { once: true },
  );
})().catch((error: unknown) => {
  if (statusEl) {
    statusEl.textContent =
      error instanceof Error ? error.message : "Could not connect to host.";
  }
});
