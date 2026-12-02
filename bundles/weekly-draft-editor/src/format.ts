import { defineFormat, readOpenFile } from "@ipab/open-sdk";
import type { OpenBundleReader } from "@ipab/open-sdk";
import typeDefinition from "../schemas/contribution.json" with { type: "json" };
import { draftSchema } from "./model.js";
import type { Draft } from "./model.js";

export async function checkAttachments(
  bundle: OpenBundleReader,
  draft: Draft,
  signal?: AbortSignal,
) {
  for (const attachment of draft.attachments ?? []) {
    if (!bundle.files.includes(attachment.path))
      throw new Error(`Missing attachment: ${attachment.path}`);
    const stream = await bundle.readFile(
      attachment.path,
      signal ? { signal } : {},
    );
    const bytes = await readOpenFile(stream, 16 * 1024 * 1024, signal);
    const ascii = (start: number, end: number) =>
      new TextDecoder().decode(bytes.subarray(start, end));
    const valid =
      attachment.mediaType === "image/png"
        ? [137, 80, 78, 71, 13, 10, 26, 10].every(
            (value, index) => bytes[index] === value,
          )
        : attachment.mediaType === "image/jpeg"
          ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
          : attachment.mediaType === "image/webp"
            ? ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP"
            : bytes.length >= 12 && ascii(4, 8) === "ftyp";
    if (!valid)
      throw new Error(
        `Attachment signature does not match ${attachment.mediaType}: ${attachment.path}`,
      );
  }
}
export const draftFormat = defineFormat({
  model: draftSchema,
  type: typeDefinition,
  async load(bundle, { signal }) {
    const bytes = await readOpenFile(
      await bundle.readFile(bundle.manifest.entry, signal ? { signal } : {}),
      1024 * 1024,
      signal,
    );
    const draft = draftSchema.parse(
      JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)),
    );
    await checkAttachments(bundle, draft, signal);
    return draft;
  },
  save(draft, { bundle }) {
    const bytes = new TextEncoder().encode(
      `${JSON.stringify(draft, null, 2)}\n`,
    );
    if (bytes.length > 1024 * 1024)
      throw new Error("Encoded draft exceeds 1 MiB.");
    return { [bundle.manifest.entry]: bytes };
  },
});
