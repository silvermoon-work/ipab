import { connectWebApp } from "@ipab/web-app/browser";
import { z } from "zod";
import type { Draft } from "./model.js";

interface Snapshot {
  draft: Draft;
  hash: string;
}
async function mount() {
  const connection = await connectWebApp();
  const element = <T extends HTMLElement>(id: string) => {
    const found = document.getElementById(id);
    if (!found) throw new Error(`Missing editor element: ${id}`);
    return found as T;
  };
  const title = element<HTMLInputElement>("title");
  const body = element<HTMLTextAreaElement>("body");
  const authors = element<HTMLTextAreaElement>("authors");
  const mode = element<HTMLSelectElement>("author-mode");
  const link = element<HTMLInputElement>("link");
  const status = element("status");
  let shared: Snapshot | undefined;
  let dirty = false;
  let epoch = 0;
  let busy = false;
  let stopped = false;
  const message = (text: string, error = false) => {
    status.textContent = text;
    status.classList.toggle("error", error);
  };
  const showChecks = (encoded: string) => {
    const result = z
      .object({
        errors: z.array(z.string()),
        warnings: z.array(z.string()),
        lengths: z.object({ title: z.number(), body: z.number() }),
      })
      .parse(JSON.parse(encoded) as unknown);
    element("checks").textContent = [
      `Title: ${result.lengths.title} / 2,000 characters\nBody: ${result.lengths.body} / 200,000 characters`,
      ...(result.errors.length
        ? result.errors
        : ["Required fields are complete."]),
      ...result.warnings,
    ].join("\n\n");
  };
  const request = async (
    name: string,
    input: unknown = {},
  ): Promise<string> => {
    const result = await connection.request(name, JSON.stringify(input));
    if (typeof result !== "string") throw new Error("Invalid editor response.");
    return result;
  };
  const preview = () => {
    element("preview").textContent = `${title.value}\n\n${body.value}`;
  };
  const show = (snapshot: Snapshot) => {
    shared = snapshot;
    title.value = snapshot.draft.title;
    body.value = snapshot.draft.body;
    link.value = snapshot.draft.externalLink ?? "";
    mode.value =
      snapshot.draft.authors === undefined
        ? "unspecified"
        : snapshot.draft.authors.length
          ? "named"
          : "clear";
    authors.value = snapshot.draft.authors?.join("\n") ?? "";
    authors.disabled = mode.value !== "named";
    const files = element("attachments");
    files.replaceChildren();
    for (const file of snapshot.draft.attachments ?? []) {
      const item = document.createElement("li");
      item.textContent = `${file.path} (${file.mediaType})${file.alt ? `: ${file.alt}` : ""}`;
      files.append(item);
    }
    if (!files.childElementCount) files.textContent = "No attachments.";
    dirty = false;
    preview();
  };
  const read = async (discard = false) => {
    const before = epoch;
    const parsed: unknown = JSON.parse(await request("read_draft"));
    if (
      !parsed ||
      typeof parsed !== "object" ||
      !("draft" in parsed) ||
      !("hash" in parsed) ||
      typeof parsed.hash !== "string"
    )
      throw new Error("Invalid shared draft snapshot.");
    const snapshot = parsed as Snapshot;
    if (before !== epoch) return;
    if (dirty && !discard) {
      if (shared?.hash !== snapshot.hash)
        message(
          "An Agent changed the shared draft. Your local text is preserved; reload before applying.",
          true,
        );
    } else show(snapshot);
  };
  const execute = async (operation: () => Promise<void>) => {
    if (busy || stopped) return;
    busy = true;
    try {
      await operation();
    } catch (error) {
      message(error instanceof Error ? error.message : String(error), true);
    } finally {
      busy = false;
    }
  };
  element<HTMLFormElement>("draft").addEventListener("input", () => {
    epoch++;
    dirty = true;
    element("checks").textContent =
      "Checks need refreshing after your changes are applied.";
    authors.disabled = mode.value !== "named";
    preview();
    message("Local changes have not been applied to the shared draft.");
  });
  element<HTMLFormElement>("draft").addEventListener("submit", (event) => {
    event.preventDefault();
    void execute(async () => {
      if (!shared) throw new Error("Wait for the shared draft to load.");
      const value: Draft = {
        ...shared.draft,
        title: title.value,
        body: body.value,
      };
      delete value.authors;
      delete value.externalLink;
      if (mode.value === "named") {
        value.authors = authors.value
          .split("\n")
          .map((author) => author.trim())
          .filter(Boolean);
        if (!value.authors.length)
          throw new Error(
            "Enter at least one author or choose a different attribution option.",
          );
      }
      if (mode.value === "clear") value.authors = [];
      if (link.value.trim()) value.externalLink = link.value.trim();
      const submittedEpoch = epoch;
      await request("update_draft", {
        expectedModelHash: shared.hash,
        draft: value,
      });
      if (submittedEpoch === epoch) await read(true);
      message(
        submittedEpoch === epoch
          ? "Changes applied. Save a snapshot to keep them."
          : "Earlier changes applied; newer local edits remain. Reload and merge before applying again.",
      );
    });
  });
  element("reload").addEventListener("click", () => {
    void execute(async () => {
      if (dirty && !window.confirm("Discard your unapplied local changes?"))
        return;
      await read(true);
      message("Shared draft loaded.");
    });
  });
  for (const name of [
    "validate",
    "prepare",
    "checkpoint",
    "finish",
    "cancel",
  ]) {
    element(name).addEventListener("click", () => {
      void execute(async () => {
        if (dirty && name !== "cancel")
          throw new Error("Apply local changes first.");
        if (
          name === "cancel" &&
          !window.confirm(
            "Cancel without a final result? Unpinned snapshots lose their temporary retention.",
          )
        )
          return;
        const action =
          name === "validate"
            ? "validate_submission"
            : name === "prepare"
              ? "prepare_contribution"
              : name;
        const result = await request(action);
        if (name === "prepare") element("handoff").textContent = result;
        else if (name === "validate") showChecks(result);
        else element("saved").textContent = result;
        message(
          name === "prepare"
            ? "Working-copy handoff prepared; nothing was uploaded."
            : name === "validate"
              ? "Draft checked."
              : name === "checkpoint"
                ? "Snapshot saved. Pin its CID before exiting."
                : name === "finish"
                  ? "Editing finished. Nothing was submitted to Weekly."
                  : "Session cancelled.",
        );
        if (name === "finish" || name === "cancel") {
          stopped = true;
          connection.close();
          for (const control of document.querySelectorAll<
            | HTMLInputElement
            | HTMLTextAreaElement
            | HTMLSelectElement
            | HTMLButtonElement
          >("button,input,textarea,select"))
            control.disabled = true;
        }
      });
    });
  }
  try {
    await read();
    showChecks(await request("validate_submission"));
    message("Connected. Web and MCP share this draft.");
  } catch (error) {
    connection.close();
    throw error;
  }
  const timer = window.setInterval(() => {
    if (!busy && !stopped) void execute(() => read());
  }, 1500);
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
void mount().catch((error: unknown) => {
  const status = document.getElementById("status");
  if (status) {
    status.textContent = error instanceof Error ? error.message : String(error);
    status.classList.add("error");
  }
});
