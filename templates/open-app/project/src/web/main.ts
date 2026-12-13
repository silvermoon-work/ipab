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

  let busy = false;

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
  }

  const runAction = (label: string, action: () => Promise<void>) => {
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
      if (
        result.remoteCid !== null &&
        window.confirm(
          `Remote target changed (${result.remoteCid}). Overwrite remote with your local version?`,
        )
      ) {
        const forced = await runtime.save({ expectCid: result.remoteCid });
        statusEl.textContent =
          forced.status === "saved"
            ? `Saved to ${result.uri}: ${forced.bundleCid}`
            : `Save status: ${forced.status}`;
      } else {
        statusEl.textContent = `Save conflict on ${result.uri} (remote: ${result.remoteCid ?? "missing"}).`;
      }
    });
  });

  closeBtn.addEventListener("click", () => {
    if (
      runtime.current.meta.dirty &&
      !window.confirm(
        "You have unsaved changes that will not be committed. Close session anyway?",
      )
    ) {
      return;
    }
    runAction("Closing session", async () => {
      await runtime.close();
      statusEl.textContent = `Session closed (confirmed: ${runtime.current.meta.confirmedCid}).`;
    });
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
