import { defineAction, defineEditor, defineOpenApp } from "@ipab/open-sdk";
import { z } from "zod";
import { draftFormat } from "./format.js";
import {
  contribution,
  draftSchema,
  hashDraft,
  validateSubmission,
} from "./model.js";
import { draftWeb, draftMcp } from "./interfaces.js";

const empty = z.object({}).strict();
export const readDraft = defineAction({
  kind: "read",
  model: draftSchema,
  input: empty,
  output: z.object({ draft: draftSchema, hash: z.string() }).strict(),
  run: ({ model }) => ({ draft: model, hash: hashDraft(model) }),
});
export const updateDraft = defineAction({
  kind: "write",
  model: draftSchema,
  input: z
    .object({ expectedModelHash: z.string(), draft: draftSchema })
    .strict(),
  output: readDraft.output,
  run({ model, input }) {
    if (hashDraft(model) !== input.expectedModelHash)
      throw new Error(
        "Draft conflict: reload the shared draft before applying changes.",
      );
    if (
      JSON.stringify(model.attachments) !==
      JSON.stringify(input.draft.attachments)
    )
      throw new Error(
        "Attachments are read-only. Rebuild the content Bundle to change files.",
      );
    for (const key of ["authors", "externalLink"] as const) delete model[key];
    Object.assign(model, input.draft);
    return { draft: model, hash: hashDraft(model) };
  },
});
export const validateDraft = defineAction({
  kind: "read",
  model: draftSchema,
  input: empty,
  output: z.object({
    errors: z.array(z.string()),
    warnings: z.array(z.string()),
    lengths: z.object({ title: z.number(), body: z.number() }),
  }),
  run: ({ model }) => validateSubmission(model),
});
export const prepareContribution = defineAction({
  kind: "read",
  model: draftSchema,
  input: empty,
  output: z.object({
    fields: z.object({
      title: z.string(),
      body: z.string(),
      authors: z.array(z.string()).optional(),
      externalLink: z.string().optional(),
    }),
    attachments: z.array(z.unknown()),
    warnings: z.array(z.string()),
  }),
  run: ({ model }) => contribution(model),
});
export const draftApp = defineOpenApp({
  editors: [
    defineEditor({
      id: "weekly-contribution",
      model: draftSchema,
      formats: [draftFormat],
      actions: {
        read_draft: readDraft,
        update_draft: updateDraft,
        validate_submission: validateDraft,
        prepare_contribution: prepareContribution,
      },
      web: draftWeb,
      mcp: draftMcp,
    }),
  ],
});
