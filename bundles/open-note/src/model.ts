import { defineModel } from "@ipab/open-sdk";
import { z } from "zod";

export const noteSchema = z
  .object({ title: z.string(), text: z.string() })
  .strict();
export const noteModel = defineModel(noteSchema);
