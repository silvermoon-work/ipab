import { connectWebApp } from "@ipab/web-app-sdk/browser";
import { NoteDraft } from "./browser-state.js";

export async function mountNote(
  document: Document,
  window: Window,
): Promise<void> {
  const connection = await connectWebApp();
  const title = document.querySelector<HTMLInputElement>("#title")!;
  const text = document.querySelector<HTMLTextAreaElement>("#text")!;
  const status = document.querySelector<HTMLElement>("#status")!;
  const revision = document.querySelector<HTMLElement>("#revision")!;
  const form = document.querySelector<HTMLFormElement>("#note")!;
  const draft = new NoteDraft();
  let stopped = false;
  let busy = false;
  let editEpoch = 0;
  const show = () => {
    title.value = draft.value.title;
    text.value = draft.value.text;
    revision.textContent = String(draft.revision);
  };
  const read = async (discard = false, expectedEdit = editEpoch) => {
    const result = await connection.request("read_entry", null);
    if (!result || typeof result !== "object" || Array.isArray(result))
      throw new Error("Invalid note response");
    const { model, revision: current } = result;
    if (
      !model ||
      typeof model !== "object" ||
      Array.isArray(model) ||
      typeof model.title !== "string" ||
      typeof model.text !== "string" ||
      typeof current !== "number"
    )
      throw new Error("Invalid note response");
    const value = { title: model.title, text: model.text };
    const accepted = discard && expectedEdit === editEpoch;
    if (accepted) draft.accept(value, current);
    if (accepted || draft.receive(value, current)) show();
    if (draft.conflict)
      status.textContent =
        "The shared note changed. Your unsaved draft is preserved. Reload shared note before editing again, or explicitly apply your draft.";
  };
  form.addEventListener("input", () => {
    editEpoch++;
    draft.edit({ title: title.value, text: text.value });
    status.textContent = "Unsaved local draft (not yet shared).";
  });
  const execute = async (operation: () => Promise<void>) => {
    if (busy || stopped) return;
    busy = true;
    try {
      await operation();
    } catch (error) {
      status.textContent =
        error instanceof Error ? error.message : "Request failed";
    } finally {
      busy = false;
    }
  };
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void execute(async () => {
      if (
        draft.conflict &&
        !window.confirm("Replace the newer shared note with your local draft?")
      )
        return;
      const submittedEdit = editEpoch;
      await connection.request("update_note", {
        title: title.value,
        text: text.value,
      });
      await read(true, submittedEdit);
      status.textContent = draft.dirty
        ? "Earlier draft applied; newer local edits are still unsaved."
        : "Draft applied to the shared session. Checkpoint or finish to save a Bundle.";
    });
  });
  document.querySelector("#reload")!.addEventListener("click", () => {
    void execute(async () => {
      if (draft.dirty && !window.confirm("Discard your unsaved local draft?"))
        return;
      await read(true);
      status.textContent = "Loaded shared note.";
    });
  });
  for (const name of ["checkpoint", "finish", "cancel"]) {
    document.querySelector(`#${name}`)!.addEventListener("click", () => {
      void execute(async () => {
        if (draft.dirty && name !== "cancel")
          throw new Error("Apply your local draft before saving.");
        if (
          name === "cancel" &&
          !window.confirm(
            "Cancel without a final result? Unpinned checkpoints may be garbage-collected after exit.",
          )
        )
          return;
        const result = await connection.request(name, null);
        status.textContent = `${name}: ${JSON.stringify(result)}`;
        if (name !== "checkpoint") {
          stopped = true;
          connection.close();
          for (const button of document.querySelectorAll("button"))
            button.disabled = true;
        }
      });
    });
  }
  try {
    await read();
  } catch (error) {
    connection.close();
    throw error;
  }
  status.textContent = "Connected. Edit and apply your draft to share it.";
  const timer = window.setInterval(() => {
    if (!busy && !stopped) void execute(() => read());
  }, 1000);
  window.addEventListener(
    "pagehide",
    () => {
      stopped = true;
      window.clearInterval(timer);
      connection.close();
    },
    { once: true },
  );
}

void mountNote(document, window).catch((error: unknown) => {
  document.querySelector("#status")!.textContent =
    error instanceof Error ? error.message : "Could not connect";
});
