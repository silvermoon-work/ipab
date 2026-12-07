import { defineModel } from "@ipab/open-sdk";
import { z } from "zod";

export const noteSchema = z
  .object({ title: z.string(), text: z.string() })
  .strict();
export const noteModel = defineModel(noteSchema);

export const updateNoteInputSchema = z
  .object({
    title: z.string(),
    text: z.string(),
    expectedRevision: z.number().int().nonnegative().optional(),
    force: z.boolean().optional(),
  })
  .strict();

export const updateNoteResultSchema = z
  .object({
    status: z.enum(["updated", "conflict"]),
    model: noteSchema,
    revision: z.number().int().nonnegative(),
    expectedRevision: z.number().int().nonnegative().optional(),
  })
  .strict();

export type NoteModel = z.infer<typeof noteSchema>;
export type UpdateNoteInput = z.infer<typeof updateNoteInputSchema>;
export type UpdateNoteResult = z.infer<typeof updateNoteResultSchema>;
