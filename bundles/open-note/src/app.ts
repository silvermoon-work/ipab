import {
  defineAction,
  defineEditor,
  defineFormat,
  defineOpenApp,
} from "@ipab/open-sdk";
import { z } from "zod";
import v1 from "../schemas/note.json" with { type: "json" };
import v2 from "../schemas/note-v2.json" with { type: "json" };

export { supportedTypes } from "@ipab/open-sdk";
import { noteSchema, noteModel, updateNoteInputSchema } from "./model.js";
import { applyNoteUpdate, noteWeb, noteMcp } from "./note.js";
export { applyNoteUpdate };
const v2Schema = z
  .object({
    version: z.literal(2),
    title: z.string(),
    body: z.object({ text: z.string() }).strict(),
  })
  .strict();

export async function readBounded(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<unknown> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const abort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", abort, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const next = await reader.read();
      signal?.throwIfAborted();
      if (next.done) break;
      size += next.value.length;
      if (size > 1024 * 1024)
        throw new Error("Note entry exceeds 1048576 bytes");
      chunks.push(next.value);
    }
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks)),
    ) as unknown;
  } finally {
    signal?.removeEventListener("abort", abort);
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}
const bytes = (value: unknown) => {
  const encoded = new TextEncoder().encode(
    `${JSON.stringify(value, null, 2)}\n`,
  );
  if (encoded.byteLength > 1024 * 1024)
    throw new Error("Note entry exceeds 1048576 bytes");
  return encoded;
};
export const noteV1 = defineFormat({
  type: v1,
  model: noteModel,
  async load(bundle, { signal }) {
    signal?.throwIfAborted();
    return noteSchema.parse(
      await readBounded(
        await bundle.readFile(bundle.manifest.entry, signal ? { signal } : {}),
        signal,
      ),
    );
  },
  save(model, { bundle, signal }) {
    signal?.throwIfAborted();
    return { [bundle.manifest.entry]: bytes(noteSchema.parse(model)) };
  },
});
export const noteV2 = defineFormat({
  type: v2,
  model: noteModel,
  async load(bundle, { signal }) {
    signal?.throwIfAborted();
    const note = v2Schema.parse(
      await readBounded(
        await bundle.readFile(bundle.manifest.entry, signal ? { signal } : {}),
        signal,
      ),
    );
    return { title: note.title, text: note.body.text };
  },
  save(model, { bundle, signal }) {
    signal?.throwIfAborted();
    const note = noteSchema.parse(model);
    return {
      [bundle.manifest.entry]: bytes({
        version: 2,
        title: note.title,
        body: { text: note.text },
      }),
    };
  },
});
export const readEntry = defineAction({
  kind: "read",
  model: noteModel,
  input: z.object({}).strict(),
  output: noteSchema,
  run: ({ model }) => model,
});
export const updateNote = defineAction({
  kind: "write",
  model: noteModel,
  input: updateNoteInputSchema,
  output: noteSchema,
  run: ({ model, input }) => {
    model.title = input.title;
    model.text = input.text;
    return model;
  },
});
export const noteEditor = defineEditor({
  id: "note",
  model: noteModel,
  formats: [noteV1, noteV2],
  actions: { read_entry: readEntry, update_note: updateNote },
  web: noteWeb,
  mcp: noteMcp,
});
export const noteApp = defineOpenApp({ editors: [noteEditor] });
