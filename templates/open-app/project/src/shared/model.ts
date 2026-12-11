import { z } from "zod";

export const OPEN_APP_VIEW_URI = "ui://open-app/editor.html" as const;

export const documentSchema = z
  .object({
    title: z.string(),
    text: z.string(),
  })
  .strict();

export const sessionStateSchema = z
  .object({
    model: documentSchema,
    revision: z.number().int().nonnegative(),
    readOnly: z.boolean(),
    status: z.string(),
  })
  .passthrough();

export type DocumentModel = z.infer<typeof documentSchema>;
export type SessionStatePayload = z.infer<typeof sessionStateSchema>;
