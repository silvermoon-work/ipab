import { defineModel } from "@ipab/open-sdk";
import {
  flattenDeckSlides,
  parseSlideDeck,
  parseSlideTemplate,
  SLIDE_DECK_PROTOCOL_VERSION,
  validateSlideData,
  type SlideDeckDocument,
  type SlideRevealConfig,
  type SlideTemplateManifest,
  type SlideThemeTokens,
} from "@ipab/slides-spec";
import { z } from "zod";

export const MAX_TEXT_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_ASSET_FILE_BYTES = 4 * 1024 * 1024;

export interface MountedTemplateEntry {
  readonly alias: string;
  readonly manifest: SlideTemplateManifest;
  readonly sourceCode: string;
  readonly styles: readonly string[];
}

export interface SlidesWorkingModel {
  deck: SlideDeckDocument;
  readonly templates: Readonly<Record<string, MountedTemplateEntry>>;
}

export interface TemplateSummary {
  readonly alias: string;
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly whenToUse: string;
  readonly schema: Readonly<Record<string, unknown>>;
  readonly example: unknown;
}

export const emptyInputSchema = z.object({}).strict();

export const slideThemePatchSchema = z
  .object({
    bg: z.string().min(1).optional(),
    surface: z.string().min(1).optional(),
    fg: z.string().min(1).optional(),
    muted: z.string().min(1).optional(),
    primary: z.string().min(1).optional(),
    accent: z.string().min(1).optional(),
    border: z.string().min(1).optional(),
    fontHeading: z.string().min(1).optional(),
    fontBody: z.string().min(1).optional(),
    fontMono: z.string().min(1).optional(),
  })
  .strict();

export const slideRevealConfigSchema = z
  .object({
    transition: z
      .enum(["none", "fade", "slide", "convex", "concave", "zoom"])
      .optional(),
    controls: z.boolean().optional(),
    progress: z.boolean().optional(),
    slideNumber: z.boolean().optional(),
    center: z.boolean().optional(),
    width: z.number().int().positive().optional(),
    height: z.number().int().positive().optional(),
  })
  .strict();

export const slideDeckItemSchema = z
  .object({
    id: z.string().min(1),
    template: z.string().min(1),
    notes: z.string().optional(),
    plan: z.string().optional(),
    data: z.unknown(),
  })
  .strict();

export const slideDeckSectionSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    description: z.string().optional(),
    plan: z.string().optional(),
    slides: z.array(slideDeckItemSchema).readonly(),
  })
  .strict();

export const slideDeckDocumentSchema = z
  .object({
    version: z.literal(SLIDE_DECK_PROTOCOL_VERSION),
    title: z.string().min(1),
    description: z.string().optional(),
    plan: z.string().optional(),
    theme: slideThemePatchSchema.optional(),
    reveal: slideRevealConfigSchema.optional(),
    sections: z.array(slideDeckSectionSchema).readonly(),
  })
  .strict();

export const templateSummarySchema = z
  .object({
    alias: z.string().min(1),
    id: z.string().min(1),
    title: z.string().min(1),
    description: z.string(),
    whenToUse: z.string(),
    schema: z.record(z.string(), z.unknown()),
    example: z.unknown(),
  })
  .strict();

export const readDeckOutputSchema = z
  .object({
    deck: slideDeckDocumentSchema,
    templates: z.array(templateSummarySchema),
  })
  .strict();

export const listTemplatesOutputSchema = z
  .object({
    templates: z.array(templateSummarySchema),
  })
  .strict();

export const renderDeckInputSchema = z
  .object({
    revision: z.number().int().nonnegative().optional(),
    assetMap: z.record(z.string(), z.string()).optional(),
  })
  .strict();

export const renderedSlideSchema = z
  .object({
    id: z.string().min(1),
    template: z.string().min(1),
    sectionId: z.string().min(1),
    sectionTitle: z.string().min(1),
    html: z.string(),
    notes: z.string().optional(),
  })
  .strict();

export const templateStyleSchema = z
  .object({
    templateId: z.string().min(1),
    css: z.string(),
  })
  .strict();

export const renderDeckOutputSchema = z
  .object({
    title: z.string().min(1),
    revision: z.number().int().nonnegative(),
    reveal: slideRevealConfigSchema,
    themeCss: z.string(),
    templateStyles: z.array(templateStyleSchema).readonly(),
    sectionsHtml: z.string(),
    slides: z.array(renderedSlideSchema).readonly(),
  })
  .strict();

export const updateDeckMetaInputSchema = z
  .object({
    title: z.string().min(1).optional(),
    description: z.string().nullable().optional(),
    plan: z.string().nullable().optional(),
    theme: slideThemePatchSchema.nullable().optional(),
    reveal: slideRevealConfigSchema.nullable().optional(),
  })
  .strict();

export const upsertSectionInputSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    description: z.string().nullable().optional(),
    plan: z.string().nullable().optional(),
    index: z.number().int().min(0).optional(),
  })
  .strict();

export const deleteSectionInputSchema = z
  .object({
    id: z.string().min(1),
    force: z.boolean().optional(),
  })
  .strict();

export const reorderSectionsInputSchema = z
  .object({
    ids: z.array(z.string().min(1)),
  })
  .strict();

export const upsertSlideInputSchema = z
  .object({
    id: z.string().min(1),
    sectionId: z.string().min(1).optional(),
    template: z.string().min(1),
    notes: z.string().nullable().optional(),
    plan: z.string().nullable().optional(),
    data: z.unknown(),
    index: z.number().int().min(0).optional(),
  })
  .strict();

export const deleteSlideInputSchema = z
  .object({
    id: z.string().min(1),
  })
  .strict();

export const reorderSlidesInputSchema = z
  .object({
    sectionId: z.string().min(1),
    ids: z.array(z.string().min(1)),
  })
  .strict();

export function toTemplateSummary(
  entry: MountedTemplateEntry,
): TemplateSummary {
  return {
    alias: entry.alias,
    id: entry.manifest.id,
    title: entry.manifest.title,
    description: entry.manifest.description,
    whenToUse: entry.manifest.whenToUse,
    schema: entry.manifest.schema,
    example: entry.manifest.example,
  };
}

export function listTemplateSummaries(
  templates: Readonly<Record<string, MountedTemplateEntry>>,
): TemplateSummary[] {
  return Object.keys(templates)
    .sort()
    .map((alias) => toTemplateSummary(templates[alias]!));
}

export function resolveOptionalField(
  current: string | undefined,
  patch: string | null | undefined,
): string | undefined {
  if (patch === undefined) return current;
  if (patch === null) return undefined;
  return patch;
}

export function applyExactPermutation<T extends { readonly id: string }>(
  items: readonly T[],
  ids: readonly string[],
  label: string,
): T[] {
  if (ids.length !== items.length) {
    throw new Error(
      `Reordering requires exact permutation of ${items.length} ${label} ids, got ${ids.length}`,
    );
  }
  const byId = new Map(items.map((item) => [item.id, item]));
  const seen = new Set<string>();
  const reordered: T[] = [];
  for (const id of ids) {
    if (seen.has(id)) {
      throw new Error(`Duplicate ${label} id "${id}" in reorder`);
    }
    const item = byId.get(id);
    if (!item) {
      throw new Error(`Unknown ${label} id "${id}" in reorder`);
    }
    seen.add(id);
    reordered.push(item);
  }
  return reordered;
}

export function validateDeckSlides(
  deck: SlideDeckDocument,
  templates: Readonly<Record<string, MountedTemplateEntry>>,
): void {
  for (const { slide } of flattenDeckSlides(deck)) {
    const template = templates[slide.template];
    if (!template) {
      throw new Error(
        `Slide "${slide.id}" references unmounted template "${slide.template}"`,
      );
    }
    validateSlideData(template.manifest, slide.data);
  }
}

export function stripUndefinedTheme(
  input: z.infer<typeof slideThemePatchSchema>,
): Partial<SlideThemeTokens> {
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

export function stripUndefinedReveal(
  input: z.infer<typeof slideRevealConfigSchema>,
): SlideRevealConfig {
  const result: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (value !== undefined) {
      result[key] = value;
    }
  }
  return result;
}

function parseMountedTemplateEntry(
  alias: string,
  value: unknown,
): MountedTemplateEntry {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new Error(`Invalid mounted template entry for "${alias}"`);
  }
  const record = value as Record<string, unknown>;
  if (typeof record.alias !== "string" || record.alias !== alias) {
    throw new Error(`Mounted template alias mismatch for "${alias}"`);
  }
  if (typeof record.sourceCode !== "string" || record.sourceCode.length === 0) {
    throw new Error(`Mounted template "${alias}" sourceCode must be non-empty`);
  }
  if (
    !Array.isArray(record.styles) ||
    !record.styles.every((item): item is string => typeof item === "string")
  ) {
    throw new Error(`Mounted template "${alias}" styles must be string[]`);
  }
  const manifest = parseSlideTemplate(record.manifest);
  return {
    alias,
    manifest,
    sourceCode: record.sourceCode,
    styles: [...record.styles],
  };
}

export const slidesModel = defineModel<SlidesWorkingModel>({
  parse(value: unknown): SlidesWorkingModel {
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      throw new Error("Slides working model must be an object");
    }
    const record = value as Record<string, unknown>;
    const deck = parseSlideDeck(record.deck);
    if (
      !record.templates ||
      typeof record.templates !== "object" ||
      Array.isArray(record.templates)
    ) {
      throw new Error("Slides working model templates must be an object");
    }
    const templates: Record<string, MountedTemplateEntry> = {};
    for (const [alias, entry] of Object.entries(
      record.templates as Record<string, unknown>,
    )) {
      templates[alias] = parseMountedTemplateEntry(alias, entry);
    }
    validateDeckSlides(deck, templates);
    return { deck, templates };
  },
});

export async function readBoundedBytes(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  label: string,
  signal?: AbortSignal,
): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener("abort", onAbort, { once: true });
  try {
    for (;;) {
      signal?.throwIfAborted();
      const next = await reader.read();
      signal?.throwIfAborted();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > maxBytes) {
        throw new Error(`${label} exceeds ${maxBytes} bytes`);
      }
      chunks.push(next.value);
    }
    return new Uint8Array(Buffer.concat(chunks));
  } finally {
    signal?.removeEventListener("abort", onAbort);
    try {
      await reader.cancel();
    } finally {
      reader.releaseLock();
    }
  }
}

export async function readBoundedText(
  stream: ReadableStream<Uint8Array>,
  maxBytes: number,
  label: string,
  signal?: AbortSignal,
): Promise<string> {
  const bytes = await readBoundedBytes(stream, maxBytes, label, signal);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

const MIME_BY_EXTENSION: Readonly<Record<string, string>> = {
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  webp: "image/webp",
  gif: "image/gif",
  avif: "image/avif",
  ico: "image/x-icon",
  mp4: "video/mp4",
  webm: "video/webm",
  mp3: "audio/mpeg",
  ogg: "audio/ogg",
  wav: "audio/wav",
  woff: "font/woff",
  woff2: "font/woff2",
  css: "text/css; charset=utf-8",
  json: "application/json",
  txt: "text/plain; charset=utf-8",
  pdf: "application/pdf",
};

export function mimeTypeForPath(path: string): string {
  const ext = path.split(".").at(-1)?.toLowerCase() ?? "";
  return MIME_BY_EXTENSION[ext] ?? "application/octet-stream";
}
