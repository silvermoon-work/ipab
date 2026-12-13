import { z } from "zod";

export const NOTE_EDITOR_VIEW_URI = "ui://ipab-open-note/editor" as const;
export const NOTE_EDITOR_ASSET_PATH = "resources/mcp/editor.html" as const;

export const noteSchema = z
  .object({ title: z.string(), text: z.string() })
  .strict();

export type NoteModel = z.infer<typeof noteSchema>;
