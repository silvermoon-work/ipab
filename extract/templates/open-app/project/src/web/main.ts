import {
  bootEditorView,
  type EditorViewMount,
  type OpenSessionViewState,
} from "@ipab/open-sdk/editor/view";
import type { DocumentModel } from "../shared/model.js";

export const mountDocumentView: EditorViewMount<DocumentModel, HTMLElement> = (
  container,
  runtime,
) => {
  const titleInput = container.querySelector<HTMLInputElement>("#doc-title");
  const textInput = container.querySelector<HTMLTextAreaElement>("#doc-text");
  const metaEl = container.querySelector<HTMLElement>("#session-meta");
  const statusEl = container.querySelector<HTMLElement>("#status");
  const applyBtn = container.querySelector<HTMLButtonElement>("#apply-btn");
  const saveBtn = container.querySelector<HTMLButtonElement>("#save-btn");
  const closeBtn = container.querySelector<HTMLButtonElement>("#close-btn");

  if (
    !titleInput ||
    !textInput ||
    !metaEl ||
    !statusEl ||
    !applyBtn ||
    !saveBtn ||
    !closeBtn
  ) {
    return;
  }

  let confirmBar = container.querySelector<HTMLElement>("#confirm-bar");
  let confirmMessage = container.querySelector<HTMLElement>("#confirm-message");
  let confirmAcceptBtn = container.querySelector<HTMLButtonElement>(
    "#confirm-accept-btn",
  );
  let confirmCancelBtn = container.querySelector<HTMLButtonElement>(
    "#confirm-cancel-btn",
  );

  if (
    !confirmBar ||
    !confirmMessage ||
    !confirmAcceptBtn ||
    !confirmCancelBtn
  ) {
    const doc = container.ownerDocument;
    confirmBar = doc.createElement("div");
    confirmBar.id = "confirm-bar";
    confirmBar.className = "confirm-bar";
    confirmBar.setAttribute("role", "alertdialog");
    confirmBar.setAttribute("aria-live", "polite");
    confirmBar.hidden = true;

    confirmMessage = doc.createElement("span");
    confirmMessage.id = "confirm-message";

    const actions = doc.createElement("div");
    actions.className = "confirm-actions";

    confirmAcceptBtn = doc.createElement("button");
    confirmAcceptBtn.id = "confirm-accept-btn";
    confirmAcceptBtn.type = "button";
    confirmAcceptBtn.className = "primary";

    confirmCancelBtn = doc.createElement("button");
    confirmCancelBtn.id = "confirm-cancel-btn";
    confirmCancelBtn.type = "button";

    actions.append(confirmAcceptBtn, confirmCancelBtn);
    confirmBar.append(confirmMessage, actions);
    container.insertBefore(confirmBar, statusEl);
  }

  let busy = false;
  let confirmingClose = false;

  function renderConfirmation(isOpen: boolean): void {
    if (!confirmingClose || !isOpen) {
      confirmingClose = false;
      confirmBar!.hidden = true;
      confirmMessage!.textContent = "";
      confirmAcceptBtn!.disabled = true;
      confirmCancelBtn!.disabled = true;
      return;
    }
    confirmBar!.hidden = false;
    confirmMessage!.textContent =
      "You have changes that have not been derived. Close session anyway?";
    confirmAcceptBtn!.textContent = "Close Anyway";
    confirmCancelBtn!.textContent = "Keep Editing";
    confirmAcceptBtn!.disabled = busy;
    confirmCancelBtn!.disabled = busy;
  }

  function confirmClose(next: boolean): void {
    confirmingClose = next;
    renderConfirmation(runtime.current.meta.status === "open");
  }

  function render(state: OpenSessionViewState<DocumentModel>): void {
    const { model, meta } = state;
    titleInput!.value = model.title;
    textInput!.value = model.text;

    const mode = meta.readOnly ? "read-only" : "editable";
    const dirtyLabel = meta.dirty ? "dirty" : "clean";
    metaEl!.textContent = `Rev ${String(meta.revision)} · ${dirtyLabel} · ${meta.status} · ${mode} · ${meta.derivedCid ?? meta.baseCid}`;

    const isOpen = meta.status === "open";
    const editable = !busy && !meta.readOnly && isOpen;
    titleInput!.disabled = !editable;
    textInput!.disabled = !editable;
    applyBtn!.disabled = !editable;
    saveBtn!.hidden = !meta.canDerive;
    saveBtn!.disabled = !editable || !meta.canDerive;
    closeBtn!.disabled = busy || !isOpen;
    renderConfirmation(isOpen);
  }

  const runAction = (label: string, action: () => Promise<void>) => {
    confirmingClose = false;
    busy = true;
    render(runtime.current);
    statusEl.textContent = `${label}...`;
    void action()
      .catch((error: unknown) => {
        statusEl.textContent =
          error instanceof Error ? error.message : `${label} failed.`;
      })
      .finally(() => {
        busy = false;
        render(runtime.current);
      });
  };

  applyBtn.addEventListener("click", () => {
    runAction("Applying changes", async () => {
      const result = await runtime.apply("update_document", {
        title: titleInput.value,
        text: textInput.value,
      });
      if (result.isError) throw new Error("Document update failed.");
      statusEl.textContent = "Document updated in session memory.";
    });
  });

  saveBtn.addEventListener("click", () => {
    runAction("Deriving Bundle", async () => {
      const result = await runtime.derive();
      statusEl.textContent =
        result.status === "derived"
          ? `Derived Bundle: ${result.bundleCid}`
          : `No changes (${result.bundleCid}).`;
    });
  });

  closeBtn.addEventListener("click", () => {
    if (
      runtime.current.meta.dirty &&
      runtime.current.meta.derivedCid === null
    ) {
      confirmClose(true);
      statusEl.textContent =
        "Unsaved changes detected. Confirm closing below or keep editing.";
      return;
    }
    runAction("Closing session", async () => {
      await runtime.close();
      statusEl.textContent = "Session closed.";
    });
  });

  confirmAcceptBtn.addEventListener("click", () => {
    if (!confirmingClose) return;
    runAction("Closing session", async () => {
      await runtime.close();
      statusEl.textContent = "Session closed.";
    });
  });

  confirmCancelBtn.addEventListener("click", () => {
    if (!confirmingClose) return;
    confirmClose(false);
    statusEl.textContent =
      "Close cancelled. Your edits remain in session memory.";
  });

  const unsubscribe = runtime.subscribe((state) => {
    render(state);
  });

  render(runtime.current);
  statusEl.textContent = "Ready.";

  return () => {
    unsubscribe();
  };
};

const container = document.querySelector<HTMLElement>("#open-app");
if (container) {
  void bootEditorView<DocumentModel, HTMLElement>({
    appInfo: { name: "open-app-view", version: "0.1.0" },
    container,
    mount: mountDocumentView,
  })
    .then((handle) => {
      window.addEventListener(
        "pagehide",
        () => {
          handle.destroy();
        },
        { once: true },
      );
    })
    .catch((error: unknown) => {
      const statusEl = container.querySelector<HTMLElement>("#status");
      if (statusEl) {
        statusEl.textContent =
          error instanceof Error ? error.message : "Could not connect to host.";
      }
    });
}
