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

  type PendingConfirmation =
    | {
        readonly kind: "overwrite";
        readonly uri: string;
        readonly remoteCid: string;
      }
    | { readonly kind: "close" };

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
  let pendingConfirmation: PendingConfirmation | null = null;

  function renderConfirmation(isOpen: boolean): void {
    if (!pendingConfirmation || !isOpen) {
      pendingConfirmation = null;
      confirmBar!.hidden = true;
      confirmMessage!.textContent = "";
      confirmAcceptBtn!.disabled = true;
      confirmCancelBtn!.disabled = true;
      return;
    }
    confirmBar!.hidden = false;
    if (pendingConfirmation.kind === "overwrite") {
      confirmMessage!.textContent = `Remote target changed (${pendingConfirmation.remoteCid}). Overwrite remote with your local version?`;
      confirmAcceptBtn!.textContent = "Overwrite Remote";
      confirmCancelBtn!.textContent = "Cancel";
    } else {
      confirmMessage!.textContent =
        "You have unsaved changes that will not be committed. Close session anyway?";
      confirmAcceptBtn!.textContent = "Close Anyway";
      confirmCancelBtn!.textContent = "Keep Editing";
    }
    confirmAcceptBtn!.disabled = busy;
    confirmCancelBtn!.disabled = busy;
  }

  function setConfirmation(next: PendingConfirmation | null): void {
    pendingConfirmation = next;
    renderConfirmation(runtime.current.meta.status === "open");
  }

  function render(state: OpenSessionViewState<DocumentModel>): void {
    const { model, meta } = state;
    titleInput!.value = model.title;
    textInput!.value = model.text;

    const mode = meta.readOnly ? "read-only" : "editable";
    const dirtyLabel = meta.dirty ? "dirty" : "clean";
    metaEl!.textContent = `Rev ${String(meta.revision)} · ${dirtyLabel} · ${meta.status} · ${mode} · confirmed ${meta.confirmedCid}`;

    const isOpen = meta.status === "open";
    const editable = !busy && !meta.readOnly && isOpen;
    titleInput!.disabled = !editable;
    textInput!.disabled = !editable;
    applyBtn!.disabled = !editable;
    saveBtn!.hidden = meta.readOnly;
    saveBtn!.disabled = !editable;
    saveBtn!.textContent =
      meta.target?.writable === true ? "Save to Target" : "Save Checkpoint";
    closeBtn!.disabled = busy || !isOpen;
    renderConfirmation(isOpen);
  }

  const runAction = (label: string, action: () => Promise<void>) => {
    pendingConfirmation = null;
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
    runAction("Saving", async () => {
      const result = await runtime.save();
      if (result.status === "saved") {
        statusEl.textContent = result.uri
          ? `Saved to ${result.uri}: ${result.bundleCid}`
          : `Checkpoint saved: ${result.bundleCid}`;
        return;
      }
      if (result.status === "unchanged") {
        statusEl.textContent = `No changes to save (${result.bundleCid}).`;
        return;
      }
      if (result.remoteCid !== null) {
        setConfirmation({
          kind: "overwrite",
          uri: result.uri,
          remoteCid: result.remoteCid,
        });
        statusEl.textContent = `Save conflict on ${result.uri} (remote: ${result.remoteCid}). Confirm overwrite below or cancel.`;
      } else {
        statusEl.textContent = `Save conflict on ${result.uri} (remote: missing).`;
      }
    });
  });

  closeBtn.addEventListener("click", () => {
    if (runtime.current.meta.dirty) {
      setConfirmation({ kind: "close" });
      statusEl.textContent =
        "Unsaved changes detected. Confirm closing below or keep editing.";
      return;
    }
    runAction("Closing session", async () => {
      await runtime.close();
      statusEl.textContent = `Session closed (confirmed: ${runtime.current.meta.confirmedCid}).`;
    });
  });

  confirmAcceptBtn.addEventListener("click", () => {
    const confirmation = pendingConfirmation;
    if (!confirmation) return;
    if (confirmation.kind === "overwrite") {
      runAction("Overwriting remote", async () => {
        const forced = await runtime.save({
          expectCid: confirmation.remoteCid,
        });
        statusEl.textContent =
          forced.status === "saved"
            ? `Saved to ${confirmation.uri}: ${forced.bundleCid}`
            : `Save status: ${forced.status}`;
      });
      return;
    }
    runAction("Closing session", async () => {
      await runtime.close();
      statusEl.textContent = `Session closed (confirmed: ${runtime.current.meta.confirmedCid}).`;
    });
  });

  confirmCancelBtn.addEventListener("click", () => {
    const confirmation = pendingConfirmation;
    if (!confirmation) return;
    setConfirmation(null);
    statusEl.textContent =
      confirmation.kind === "overwrite"
        ? `Save conflict on ${confirmation.uri} (remote: ${confirmation.remoteCid}). Overwrite cancelled.`
        : "Close cancelled. Your edits remain in session memory.";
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
          handle.dispose();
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
