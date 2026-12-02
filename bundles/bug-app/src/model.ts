import { z } from "zod";

export const ENTRY_LIMIT = 24 * 1024;
export const MEDIA_LIMIT = 32 * 1024 * 1024;
export const CHUNK_SIZE = 24 * 1024;
export const contentTypes = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
  "video/mp4",
  "video/webm",
] as const;
const nonblank = (max: number) => z.string().min(1).max(max).regex(/\S/);
export const mediaSchema = z
  .object({
    path: z.string().regex(/^media\/[a-zA-Z0-9][a-zA-Z0-9._-]{0,159}$/),
    contentType: z.enum(contentTypes),
    alt: nonblank(500),
    caption: z.string().max(1000).optional(),
  })
  .strict();
export const sectionSchema = z
  .object({
    text: nonblank(4000),
    media: z.array(mediaSchema).max(8),
  })
  .strict();
export const bugSchema = z
  .object({
    version: z.literal(1),
    title: nonblank(240),
    product: z
      .object({ name: nonblank(120), version: nonblank(120).optional() })
      .strict()
      .optional(),
    priority: z.enum(["P0", "P1", "P2", "P3", "P4"]).optional(),
    severity: z
      .enum(["blocker", "critical", "major", "minor", "trivial"])
      .optional(),
    environment: z.string().max(2000).optional(),
    reproSteps: z.array(sectionSchema).min(1).max(24),
    expected: sectionSchema,
    actual: sectionSchema,
  })
  .strict();
export type Bug = z.infer<typeof bugSchema>;
export type Media = z.infer<typeof mediaSchema>;
export type Section = z.infer<typeof sectionSchema>;

export function sections(bug: Bug): Section[] {
  return [...bug.reproSteps, bug.expected, bug.actual];
}
export function referencedMedia(bug: Bug): Media[] {
  const found = new Map<string, Media>();
  for (const section of sections(bug)) {
    for (const media of section.media) {
      const previous = found.get(media.path);
      if (previous && previous.contentType !== media.contentType)
        throw new Error(`Conflicting media content types: ${media.path}`);
      found.set(media.path, media);
    }
  }
  return [...found.values()];
}
export function parseBug(value: unknown): Bug {
  const bug = bugSchema.parse(value);
  if (new TextEncoder().encode(JSON.stringify(bug)).length > ENTRY_LIMIT)
    throw new Error("Bug entry exceeds 24 KiB; shorten text or captions.");
  referencedMedia(bug);
  return bug;
}
export function base64ByteLength(value: string): number {
  const padding = value.endsWith("==") ? 2 : value.endsWith("=") ? 1 : 0;
  const end = value.length - padding;
  const alphabet =
    "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  if (
    value.length % 4 !== 0 ||
    /[^A-Za-z0-9+/=]/.test(value) ||
    (value.indexOf("=") !== -1 && value.indexOf("=") !== end) ||
    (padding > 0 &&
      (alphabet.indexOf(value[end - 1]!) & (padding === 2 ? 15 : 3)) !== 0)
  )
    throw new Error("Invalid media base64.");
  return (value.length / 4) * 3 - padding;
}
export function decodeBase64(value: string): Uint8Array {
  const bytes = new Uint8Array(base64ByteLength(value));
  const binary = atob(value);
  for (let index = 0; index < binary.length; index++)
    bytes[index] = binary.charCodeAt(index);
  return bytes;
}
export const modelSchema = z
  .object({
    bug: bugSchema,
    media: z.record(z.string(), z.string()),
  })
  .strict();
export type BugModel = z.infer<typeof modelSchema>;
export const bugModel = {
  parse(value: unknown): BugModel {
    const model = modelSchema.parse(value);
    model.bug = parseBug(model.bug);
    const refs = referencedMedia(model.bug);
    if (Object.keys(model.media).length !== refs.length)
      throw new Error("Media files must match the Bug references.");
    let total = 0;
    for (const { path } of refs) {
      if (!Object.hasOwn(model.media, path))
        throw new Error(`Missing media: ${path}`);
      const length = base64ByteLength(model.media[path]!);
      if (!length) throw new Error(`Empty media: ${path}`);
      total += length;
      if (total > MEDIA_LIMIT) throw new Error("Bug media exceeds 32 MiB.");
    }
    return model;
  },
};
export const updateSchema = z
  .object({
    previous: bugSchema,
    bug: bugSchema,
  })
  .strict();
export function assertCurrent(current: Bug, previous: Bug): void {
  if (JSON.stringify(current) !== JSON.stringify(bugSchema.parse(previous)))
    throw new Error(
      "This Bug changed in another tab. Reload before applying your draft.",
    );
}
