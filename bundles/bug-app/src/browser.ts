import { connectWebApp } from "@ipab/web-app/browser";
import { z } from "zod";
import {
  CHUNK_SIZE,
  MEDIA_LIMIT,
  bugSchema,
  contentTypes,
  decodeBase64,
  parseBug,
} from "./model.js";
import type { Bug, Media, Section } from "./model.js";
import "./style.css";

export async function mountBug(
  document: Document,
  window: Pick<Window, "confirm" | "addEventListener">,
): Promise<() => void> {
  const connection = await connectWebApp();
  const status = document.querySelector<HTMLElement>("#status")!;
  const fields = document.querySelector<HTMLFieldSetElement>("#fields")!;
  const form = document.querySelector<HTMLFormElement>("#bug")!;
  const query = (id: string) =>
    document.querySelector<
      HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
    >(`#${id}`)!;
  let original: Bug;
  let draft: Bug;
  let dirty = false;
  let busy = false;
  let stopped = false;
  let generation = 0;
  const urls = new Set<string>();
  const response = z.discriminatedUnion("ok", [
    z.object({ ok: z.literal(true), value: z.unknown() }),
    z.object({ ok: z.literal(false), error: z.string() }),
  ]);
  async function call(name: string, input: unknown): Promise<unknown> {
    const result = response.parse(
      await connection.request(name, z.json().parse(input)),
    );
    if (!result.ok) throw new Error(result.error);
    return result.value;
  }
  const message = (text: string, error = false) => {
    status.textContent = text;
    status.dataset.error = String(error);
  };
  const releaseMedia = () => {
    generation++;
    for (const url of urls) URL.revokeObjectURL(url);
    urls.clear();
  };
  async function preview(media: Media, container: HTMLElement, epoch: number) {
    const chunks: Uint8Array<ArrayBuffer>[] = [];
    let offset = 0;
    let total: number;
    const obsolete = () => epoch !== generation || stopped;
    do {
      if (obsolete()) return;
      const next = z
        .object({
          data: z.string(),
          size: z.number().int().positive().max(MEDIA_LIMIT),
        })
        .parse(await call("read_media", { path: media.path, offset }));
      if (obsolete()) return;
      const bytes = new Uint8Array(decodeBase64(next.data));
      total = next.size;
      if (
        !bytes.length ||
        bytes.length > CHUNK_SIZE ||
        offset + bytes.length > total
      )
        throw new Error("Invalid media chunk response.");
      chunks.push(bytes);
      offset += bytes.length;
    } while (offset < total);
    const url = URL.createObjectURL(
      new Blob(chunks, { type: media.contentType }),
    );
    urls.add(url);
    const element = (() => {
      if (media.contentType.startsWith("image/")) {
        const image = document.createElement("img");
        image.alt = media.alt;
        return image;
      }
      const video = document.createElement("video");
      video.controls = true;
      video.preload = "metadata";
      video.setAttribute("aria-label", media.alt);
      return video;
    })();
    element.src = url;
    element.addEventListener("error", () => {
      container.textContent =
        "The browser cannot decode this media. Check the file format and codec.";
      URL.revokeObjectURL(url);
      urls.delete(url);
    });
    container.replaceChildren(element);
  }
  const markDirty = () => {
    dirty = true;
    message(
      "Local changes. Apply to share this session; save to create a Bundle.",
    );
  };
  function renderSection(
    section: Section,
    index: number,
    container: HTMLElement,
  ) {
    const text = document.createElement("textarea");
    text.rows = 4;
    text.maxLength = 4000;
    text.required = true;
    text.value = section.text;
    text.setAttribute(
      "aria-label",
      index < draft.reproSteps.length
        ? `Reproduction step ${index + 1}`
        : index === draft.reproSteps.length
          ? "Expected result"
          : "Actual result",
    );
    text.addEventListener("input", () => {
      section.text = text.value;
    });
    container.append(text);
    for (const media of section.media) {
      const figure = document.createElement("figure");
      const display = document.createElement("div");
      display.className = "media";
      const load = document.createElement("button");
      load.type = "button";
      load.className = "secondary";
      load.textContent = `Load ${media.contentType.startsWith("image/") ? "image" : "video"}: ${media.alt}`;
      load.addEventListener("click", () => {
        load.disabled = true;
        const epoch = generation;
        void preview(media, display, epoch).catch((error: unknown) => {
          if (epoch !== generation || stopped) return;
          display.replaceChildren(load);
          load.disabled = false;
          message(
            error instanceof Error
              ? error.message
              : "Media could not be loaded.",
            true,
          );
        });
      });
      display.append(load);
      const label = document.createElement("label");
      label.textContent = "Accessible description";
      const alt = document.createElement("input");
      alt.value = media.alt;
      alt.maxLength = 500;
      alt.required = true;
      alt.addEventListener("input", () => {
        media.alt = alt.value;
      });
      label.append(alt);
      const captionLabel = document.createElement("label");
      captionLabel.textContent = "Caption";
      const caption = document.createElement("input");
      caption.value = media.caption ?? "";
      caption.maxLength = 1000;
      caption.addEventListener("input", () => {
        media.caption = caption.value;
      });
      captionLabel.append(caption);
      const remove = document.createElement("button");
      remove.type = "button";
      remove.className = "secondary";
      remove.textContent = "Remove attachment";
      remove.addEventListener("click", () => {
        section.media.splice(section.media.indexOf(media), 1);
        markDirty();
        render();
      });
      figure.append(display, label, captionLabel, remove);
      container.append(figure);
    }
    const label = document.createElement("label");
    label.className = "attach";
    label.textContent = "Attach image or video";
    const input = document.createElement("input");
    input.type = "file";
    input.accept = contentTypes.join(",");
    input.addEventListener("change", () => {
      const file = input.files?.[0];
      if (file) void execute(() => upload(file, index));
    });
    label.append(input);
    container.append(label);
  }
  function render() {
    releaseMedia();
    query("title").value = draft.title;
    query("product").value = draft.product?.name ?? "";
    query("product-version").value = draft.product?.version ?? "";
    query("priority").value = draft.priority ?? "";
    query("severity").value = draft.severity ?? "";
    query("environment").value = draft.environment ?? "";
    document.querySelector("h1")!.textContent = draft.title;
    const steps = document.querySelector("#steps")!;
    steps.replaceChildren();
    draft.reproSteps.forEach((section, index) => {
      const item = document.createElement("li");
      renderSection(section, index, item);
      if (draft.reproSteps.length > 1) {
        const remove = document.createElement("button");
        remove.type = "button";
        remove.className = "secondary";
        remove.textContent = "Remove step";
        remove.addEventListener("click", () => {
          draft.reproSteps.splice(index, 1);
          markDirty();
          render();
        });
        item.append(remove);
      }
      steps.append(item);
    });
    for (const [id, section, index] of [
      ["expected", draft.expected, draft.reproSteps.length],
      ["actual", draft.actual, draft.reproSteps.length + 1],
    ] as const) {
      const container = document.querySelector(`#${id}`)!;
      container.replaceChildren();
      renderSection(section, index, container as HTMLElement);
    }
    document.querySelector<HTMLButtonElement>("#add-step")!.disabled =
      draft.reproSteps.length >= 24;
  }
  function collect(): Bug {
    const name = query("product").value;
    const version = query("product-version").value;
    if (!name.trim() && version.trim())
      throw new Error("Enter a product name with its version.");
    return parseBug(
      JSON.parse(
        JSON.stringify({
          ...draft,
          title: query("title").value,
          product: name.trim()
            ? { name, ...(version.trim() ? { version } : {}) }
            : undefined,
          priority: query("priority").value || undefined,
          severity: query("severity").value || undefined,
          environment: query("environment").value || undefined,
        }),
      ) as unknown,
    );
  }
  async function read() {
    const result = z
      .object({ bug: bugSchema, revision: z.number() })
      .parse(await call("read_bug", null));
    original = parseBug(result.bug);
    draft = structuredClone(original);
    dirty = false;
    document.querySelector("#revision")!.textContent =
      `Shared revision ${result.revision}`;
    render();
  }
  async function apply() {
    if (!dirty) return;
    if (!form.checkValidity())
      throw new Error("Complete the required fields before applying.");
    const next = collect();
    await call("update_bug", { previous: original, bug: next });
    await read();
  }
  async function upload(file: File, section: number) {
    if (!contentTypes.some((type) => type === file.type))
      throw new Error("Choose PNG, JPEG, GIF, WebP, MP4 or WebM media.");
    if (!file.size || file.size > MEDIA_LIMIT)
      throw new Error("Choose a nonempty file no larger than 32 MiB.");
    await apply();
    const media = { contentType: file.type, alt: file.name.slice(0, 500) };
    const { id } = z.object({ id: z.string() }).parse(
      await call("upload_start", {
        previous: original,
        section,
        media,
        size: file.size,
      }),
    );
    let finished = false;
    try {
      for (let offset = 0; offset < file.size; offset += CHUNK_SIZE) {
        message(
          `Uploading ${file.name}: ${Math.round((offset / file.size) * 100)}%`,
        );
        const bytes = new Uint8Array(
          await file.slice(offset, offset + CHUNK_SIZE).arrayBuffer(),
        );
        const data = btoa(String.fromCharCode(...bytes));
        await call("upload_chunk", { id, offset, data });
      }
      finished = true;
      await call("upload_finish", id);
    } finally {
      if (!finished) await call("upload_cancel", id);
    }
    await read();
    message(
      "Attachment added to this session. Save a checkpoint to persist it.",
    );
  }
  async function execute(operation: () => Promise<void>) {
    if (busy || stopped) return;
    busy = true;
    fields.disabled = true;
    try {
      await operation();
    } catch (error) {
      message(
        error instanceof Error ? error.message : "Operation failed.",
        true,
      );
    } finally {
      busy = false;
      fields.disabled = stopped;
    }
  }
  form.addEventListener("input", markDirty);
  for (const id of [
    "title",
    "product",
    "product-version",
    "priority",
    "severity",
    "environment",
  ]) {
    query(id).addEventListener("input", () => {
      draft = collectLoose(draft);
    });
  }
  function collectLoose(value: Bug): Bug {
    return {
      ...value,
      title: query("title").value,
      product: {
        name: query("product").value,
        version: query("product-version").value,
      },
      environment: query("environment").value,
      priority: bugSchema.shape.priority.parse(
        query("priority").value || undefined,
      ),
      severity: bugSchema.shape.severity.parse(
        query("severity").value || undefined,
      ),
    };
  }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    void execute(async () => {
      await apply();
      message("Changes applied. Save a checkpoint to persist a Bundle.");
    });
  });
  document.querySelector("#add-step")!.addEventListener("click", () => {
    if (draft.reproSteps.length >= 24) return;
    draft.reproSteps.push({ text: "", media: [] });
    markDirty();
    render();
    document
      .querySelector<HTMLTextAreaElement>("#steps li:last-child textarea")!
      .focus();
  });
  document.querySelector("#reload")!.addEventListener("click", () => {
    void execute(async () => {
      if (
        dirty &&
        !window.confirm(
          "Discard your local changes and reload the shared report?",
        )
      )
        return;
      await read();
      message("Loaded the shared report.");
    });
  });
  for (const name of ["checkpoint", "finish", "cancel"] as const) {
    document.querySelector(`#${name}`)!.addEventListener("click", () => {
      void execute(async () => {
        if (name === "cancel") {
          if (
            !window.confirm(
              "Cancel without a final result? Pin checkpoints before cancelling if you need to keep them.",
            )
          )
            return;
        } else await apply();
        const result = await call(name, null);
        if (name !== "cancel") {
          const saved = z.object({ bundleCid: z.string() }).parse(result);
          query("saved").value = saved.bundleCid;
          document.querySelector<HTMLElement>("#saved-label")!.hidden = false;
        }
        message(
          name === "checkpoint"
            ? "Checkpoint saved. Pin the CID before closing to keep it independently."
            : name === "finish"
              ? "Final Bundle saved. Session finished."
              : "Session cancelled. No final Bundle submitted.",
        );
        if (name !== "checkpoint") {
          stopped = true;
          connection.close();
        }
      });
    });
  }
  const close = () => {
    stopped = true;
    releaseMedia();
    connection.close();
  };
  window.addEventListener("pagehide", close, { once: true });
  try {
    await read();
    fields.disabled = false;
    message(
      "Ready. Text and attachments stay together in one portable Bug Bundle.",
    );
  } catch (error) {
    close();
    throw error;
  }
  return close;
}

if (typeof document !== "undefined") {
  void mountBug(document, window).catch((error: unknown) => {
    document.querySelector("#status")!.textContent =
      error instanceof Error ? error.message : "Could not connect to Bug App.";
  });
}
