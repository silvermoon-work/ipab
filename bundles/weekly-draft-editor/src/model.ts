import { createHash } from "node:crypto";
import { canonicalJson, safePath } from "@ipab/bundle/data";
import { z } from "zod";

const text = (maximum: number) =>
  z.string().refine((value) => [...value].length <= maximum, {
    message: `Must contain at most ${maximum} Unicode characters`,
  });
export const draftSchema = z
  .object({
    kind: z.literal("weekly-contribution"),
    version: z.literal(1),
    title: text(2000),
    body: text(200000),
    authors: z
      .array(
        text(100).refine(
          (value) => value.trim().length > 0,
          "Author must not be blank",
        ),
      )
      .max(20)
      .optional(),
    externalLink: text(2000)
      .refine((value) => {
        try {
          return ["http:", "https:"].includes(new URL(value).protocol);
        } catch {
          return false;
        }
      }, "Use an absolute HTTP(S) link")
      .optional(),
    attachments: z
      .array(
        z
          .object({
            id: z.string().min(1).max(100),
            path: z.string().refine((value) => {
              try {
                return safePath(value) === value && value.startsWith("assets/");
              } catch {
                return false;
              }
            }, "Attachment must use a safe assets/ path"),
            mediaType: z.enum([
              "image/png",
              "image/jpeg",
              "image/webp",
              "video/mp4",
            ]),
            alt: text(2000).optional(),
          })
          .strict(),
      )
      .superRefine((files, context) => {
        for (const field of ["id", "path"] as const) {
          if (new Set(files.map((file) => file[field])).size !== files.length)
            context.addIssue({
              code: "custom",
              message: `Duplicate attachment ${field}`,
            });
        }
      })
      .optional(),
  })
  .strict();
export type Draft = z.infer<typeof draftSchema>;
export const hashDraft = (draft: Draft): string =>
  createHash("sha256").update(canonicalJson(draft)).digest("hex");
export function validateSubmission(draft: Draft) {
  const errors: string[] = [];
  if (!draft.title.trim()) errors.push("Add an article title.");
  if (!draft.body.trim()) errors.push("Add the article body.");
  return {
    errors,
    warnings: [
      "Plain-text local preview; confirm final layout in Weekly.",
      ...(draft.authors === undefined
        ? [
            "Authors are unspecified: omit authors to preserve existing attribution.",
          ]
        : []),
    ],
    lengths: { title: [...draft.title].length, body: [...draft.body].length },
  };
}
export function contribution(draft: Draft) {
  const validation = validateSubmission(draft);
  if (validation.errors.length) throw new Error(validation.errors.join(" "));
  return {
    fields: {
      title: draft.title,
      body: draft.body,
      ...(draft.authors !== undefined ? { authors: draft.authors } : {}),
      ...(draft.externalLink !== undefined
        ? { externalLink: draft.externalLink }
        : {}),
    },
    attachments: draft.attachments ?? [],
    warnings: validation.warnings,
  };
}
