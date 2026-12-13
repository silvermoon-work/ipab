import {
  defineEditor,
  type BundleCodec,
  type EditorOperator,
  type EditorQuery,
} from "@ipab/open-sdk/editor";
import { z } from "zod";
import v1 from "../schemas/note.json" with { type: "json" };
import v2 from "../schemas/note-v2.json" with { type: "json" };
import { parseMarkdownBlocks, type MarkdownBlock } from "./markdown-blocks.js";
import {
  NOTE_EDITOR_ASSET_PATH,
  NOTE_EDITOR_VIEW_URI,
  noteSchema,
  type NoteModel,
} from "./model.js";

export { supportedTypes } from "@ipab/open-sdk/editor";
export {
  NOTE_EDITOR_ASSET_PATH,
  NOTE_EDITOR_VIEW_URI,
  noteSchema,
  type NoteModel,
};

const emptyInputSchema = z.object({}).strict();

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

export const noteV1: BundleCodec<NoteModel> = {
  type: v1,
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
};

export const noteV2: BundleCodec<NoteModel> = {
  type: v2,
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
};

export interface ShowNoteOutput {
  readonly model: NoteModel;
  readonly blocks: readonly MarkdownBlock[];
  readonly summary: string;
}

export const showNoteQuery: EditorQuery<NoteModel, Record<string, never>> = {
  description:
    "Show the shared note in the interactive Open Note view and return a plain-text summary with Markdown blocks.",
  input: emptyInputSchema,
  viewUri: NOTE_EDITOR_VIEW_URI,
  execute(model) {
    const blocks = parseMarkdownBlocks(model);
    const blockSummary = blocks
      .map(
        (block) =>
          `- [${block.id}] (${block.kind}) ${block.label}: ${block.excerpt}`,
      )
      .join("\n");
    const summary = [
      `# ${model.title || "(Untitled)"}`,
      "",
      "Blocks:",
      blockSummary,
      "",
      "Content:",
      model.text,
    ].join("\n");
    return {
      content: [{ type: "text", text: summary }],
      structuredContent: { model, blocks, summary },
    };
  },
};

export const readEntryQuery: EditorQuery<NoteModel, Record<string, never>> = {
  description:
    "Read the current shared note. No other CID or path is accessible.",
  input: emptyInputSchema,
  execute: (model) => ({ content: [], structuredContent: { ...model } }),
};

export const updateNoteOperator: EditorOperator<NoteModel, NoteModel> = {
  description:
    "Replace the shared validated note model in memory. Does not persist until save.",
  input: noteSchema,
  apply: (_prev, input) => ({
    model: { title: input.title, text: input.text },
  }),
};

export const noteEditor = defineEditor<NoteModel>({
  name: "ipab-open-note",
  version: "0.0.0",
  model: noteSchema,
  codecs: [noteV1, noteV2],
  queries: {
    show_note: showNoteQuery,
    read_entry: readEntryQuery,
  },
  operators: {
    update_note: updateNoteOperator,
  },
  views: [
    {
      resourceUri: NOTE_EDITOR_VIEW_URI,
      name: "editor",
      description: "Interactive Open Note editor and Markdown block preview",
      entry: NOTE_EDITOR_ASSET_PATH,
    },
  ],
});
