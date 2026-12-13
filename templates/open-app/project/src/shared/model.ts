import { z } from "zod";

export const OPEN_APP_VIEW_URI = "ui://open-app/editor.html" as const;

export const documentSchema = z
  .object({
    title: z.string(),
    text: z.string(),
  })
  .strict();

export type DocumentModel = z.infer<typeof documentSchema>;
