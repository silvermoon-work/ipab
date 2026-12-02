import { createHash } from "node:crypto";
import {
  defineAction,
  defineEditor,
  defineFormat,
  defineOpenApp,
  readOpenFile,
} from "@ipab/open-sdk";
import { z } from "zod";
import type from "../schemas/bug.json" with { type: "json" };
import {
  ENTRY_LIMIT,
  MEDIA_LIMIT,
  assertCurrent,
  base64ByteLength,
  bugModel,
  bugSchema,
  mediaSchema,
  parseBug,
  referencedMedia,
  sections,
  updateSchema,
} from "./model.js";
import { bugWeb } from "./web.js";

export { supportedTypes } from "@ipab/open-sdk";
export const bugFormat = defineFormat({
  type,
  model: bugModel,
  async load(bundle, { signal }) {
    const options = signal ? { signal } : {};
    const bytes = await readOpenFile(
      await bundle.readFile(bundle.manifest.entry, options),
      ENTRY_LIMIT,
      signal,
    );
    const bug = parseBug(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
    const media: Record<string, string> = {};
    let total = 0;
    for (const ref of referencedMedia(bug)) {
      signal?.throwIfAborted();
      const data = await readOpenFile(
        await bundle.readFile(ref.path, options),
        MEDIA_LIMIT - total,
        signal,
      );
      if (!data.length) throw new Error(`Empty media: ${ref.path}`);
      total += data.length;
      media[ref.path] = Buffer.from(data).toString("base64");
    }
    return bugModel.parse({ bug, media });
  },
  async save(value, { bundle, signal }) {
    signal?.throwIfAborted();
    const model = bugModel.parse(value);
    const files: Record<string, Uint8Array> = {
      [bundle.manifest.entry]: new TextEncoder().encode(
        JSON.stringify(model.bug),
      ),
    };
    for (const { path } of referencedMedia(model.bug)) {
      const bytes = Buffer.from(model.media[path]!, "base64");
      if (bundle.files.includes(path)) {
        const previous = await readOpenFile(
          await bundle.readFile(path, signal ? { signal } : {}),
          MEDIA_LIMIT,
          signal,
        );
        if (Buffer.from(previous).equals(bytes)) continue;
      }
      files[path] = bytes;
    }
    return files;
  },
});
export const updateBug = defineAction({
  kind: "write",
  model: bugModel,
  input: updateSchema,
  output: bugSchema,
  run({ model, input }) {
    assertCurrent(model.bug, input.previous);
    const next = parseBug(input.bug);
    for (const media of referencedMedia(next)) {
      const previous = referencedMedia(model.bug).find(
        (ref) => ref.path === media.path,
      );
      if (!previous || previous.contentType !== media.contentType)
        throw new Error(
          "Add media using the attachment upload, not a file path.",
        );
    }
    model.media = Object.fromEntries(
      referencedMedia(next).map(({ path }) => [path, model.media[path]!]),
    );
    model.bug = next;
    return next;
  },
});
export const attachSchema = z
  .object({
    previous: bugSchema,
    section: z.number().int().min(0).max(25),
    media: mediaSchema.omit({ path: true }),
    data: z.string().max(Math.ceil(MEDIA_LIMIT / 3) * 4),
  })
  .strict();
export const attachMedia = defineAction({
  kind: "write",
  model: bugModel,
  input: attachSchema,
  output: bugSchema,
  run({ model, input }) {
    assertCurrent(model.bug, input.previous);
    const section = sections(model.bug)[input.section];
    if (!section) throw new Error("The selected Bug section no longer exists.");
    base64ByteLength(input.data);
    const bytes = Buffer.from(input.data, "base64");
    if (!bytes.length) throw new Error("Choose a nonempty media file.");
    const extension = input.media.contentType.split("/")[1]!;
    const path = `media/${createHash("sha256").update(bytes).digest("hex")}.${extension}`;
    section.media.push({ ...input.media, path });
    model.media[path] = input.data;
    model.bug = parseBug(model.bug);
    return model.bug;
  },
});
export const bugApp = defineOpenApp({
  editors: [
    defineEditor({
      id: "bug",
      model: bugModel,
      formats: [bugFormat],
      actions: { update_bug: updateBug, attach_media: attachMedia },
      web: bugWeb,
    }),
  ],
});
