import type { BundleType } from "@ipab/bundle";
import { Ajv2020 } from "ajv/dist/2020.js";
import type { ErrorObject, ValidateFunction } from "ajv";
import { parse as parseYaml, stringify as stringifyYaml } from "yaml";
import { isSafeRelativePath } from "./paths.js";

export const SLIDE_TEMPLATE_PROTOCOL_VERSION = 1 as const;
export const SLIDE_DECK_PROTOCOL_VERSION = 2 as const;

export interface SlideTemplateRuntime {
  readonly react: string;
  readonly modules?: readonly string[];
}

export interface SlideTemplateImplementation {
  readonly entry: string;
  readonly styles?: readonly string[];
}

export interface SlideTemplateManifest {
  readonly version: typeof SLIDE_TEMPLATE_PROTOCOL_VERSION;
  readonly id: string;
  readonly title: string;
  readonly description: string;
  readonly whenToUse: string;
  readonly runtime: SlideTemplateRuntime;
  readonly implementation: SlideTemplateImplementation;
  readonly schema: Readonly<Record<string, unknown>>;
  readonly example: unknown;
}

export interface SlideThemeTokens {
  readonly bg: string;
  readonly surface: string;
  readonly fg: string;
  readonly muted: string;
  readonly primary: string;
  readonly accent: string;
  readonly border: string;
  readonly fontHeading: string;
  readonly fontBody: string;
  readonly fontMono: string;
}

export type SlideRevealTransition =
  "none" | "fade" | "slide" | "convex" | "concave" | "zoom";

export interface SlideRevealConfig {
  readonly transition?: SlideRevealTransition;
  readonly controls?: boolean;
  readonly progress?: boolean;
  readonly slideNumber?: boolean;
  readonly center?: boolean;
  readonly width?: number;
  readonly height?: number;
}

export interface SlideDeckItem {
  readonly id: string;
  readonly template: string;
  readonly notes?: string;
  readonly plan?: string;
  readonly data: unknown;
}

export interface SlideDeckSection {
  readonly id: string;
  readonly title: string;
  readonly description?: string;
  readonly plan?: string;
  readonly slides: readonly SlideDeckItem[];
}

export interface SlideDeckDocument {
  readonly version: typeof SLIDE_DECK_PROTOCOL_VERSION;
  readonly title: string;
  readonly description?: string;
  readonly plan?: string;
  readonly theme?: Partial<SlideThemeTokens>;
  readonly reveal?: SlideRevealConfig;
  readonly sections: readonly SlideDeckSection[];
}

export interface FlattenedDeckSlide {
  readonly slide: SlideDeckItem;
  readonly section: SlideDeckSection;
  readonly slideIndex: number;
  readonly slideCount: number;
  readonly sectionIndex: number;
  readonly sectionCount: number;
  readonly slideIndexInSection: number;
  readonly sectionSlideCount: number;
}

const DRAFT_2020_12 = "https://json-schema.org/draft/2020-12/schema";

const slideTemplateSchema = {
  $schema: DRAFT_2020_12,
  type: "object",
  additionalProperties: false,
  required: [
    "version",
    "id",
    "title",
    "description",
    "whenToUse",
    "runtime",
    "implementation",
    "schema",
    "example",
  ],
  properties: {
    version: { const: SLIDE_TEMPLATE_PROTOCOL_VERSION },
    id: { type: "string", pattern: "^[a-z0-9][a-z0-9-]{0,63}$" },
    title: { type: "string", minLength: 1 },
    description: { type: "string", minLength: 1 },
    whenToUse: { type: "string", minLength: 1 },
    runtime: {
      type: "object",
      additionalProperties: false,
      required: ["react"],
      properties: {
        react: { type: "string", minLength: 1 },
        modules: {
          type: "array",
          items: { type: "string", minLength: 1 },
        },
      },
    },
    implementation: {
      type: "object",
      additionalProperties: false,
      required: ["entry"],
      properties: {
        entry: { type: "string", minLength: 1 },
        styles: {
          type: "array",
          items: { type: "string", minLength: 1 },
        },
      },
    },
    schema: { type: "object" },
    example: {},
  },
} as const;

const slideDeckSchema = {
  $schema: DRAFT_2020_12,
  type: "object",
  additionalProperties: false,
  required: ["version", "title", "sections"],
  properties: {
    version: { const: SLIDE_DECK_PROTOCOL_VERSION },
    title: { type: "string", minLength: 1 },
    description: { type: "string" },
    plan: { type: "string" },
    theme: {
      type: "object",
      additionalProperties: false,
      properties: {
        bg: { type: "string", minLength: 1 },
        surface: { type: "string", minLength: 1 },
        fg: { type: "string", minLength: 1 },
        muted: { type: "string", minLength: 1 },
        primary: { type: "string", minLength: 1 },
        accent: { type: "string", minLength: 1 },
        border: { type: "string", minLength: 1 },
        fontHeading: { type: "string", minLength: 1 },
        fontBody: { type: "string", minLength: 1 },
        fontMono: { type: "string", minLength: 1 },
      },
    },
    reveal: {
      type: "object",
      additionalProperties: false,
      properties: {
        transition: {
          enum: ["none", "fade", "slide", "convex", "concave", "zoom"],
        },
        controls: { type: "boolean" },
        progress: { type: "boolean" },
        slideNumber: { type: "boolean" },
        center: { type: "boolean" },
        width: { type: "integer", minimum: 320, maximum: 3840 },
        height: { type: "integer", minimum: 240, maximum: 2160 },
      },
    },
    sections: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["id", "title", "slides"],
        properties: {
          id: { type: "string", pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$" },
          title: { type: "string", minLength: 1 },
          description: { type: "string" },
          plan: { type: "string" },
          slides: {
            type: "array",
            items: {
              type: "object",
              additionalProperties: false,
              required: ["id", "template", "data"],
              properties: {
                id: {
                  type: "string",
                  pattern: "^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$",
                },
                template: {
                  type: "string",
                  pattern: "^[a-z0-9][a-z0-9-]{0,63}$",
                },
                notes: { type: "string" },
                plan: { type: "string" },
                data: {},
              },
            },
          },
        },
      },
    },
  },
} as const;

export const slideTemplateType: BundleType = Object.freeze({
  contentType: "application/yaml",
  schema: slideTemplateSchema,
});

export const slideDeckType: BundleType = Object.freeze({
  contentType: "application/yaml",
  schema: slideDeckSchema,
});

const ajv = new Ajv2020({
  allErrors: true,
  strict: false,
  validateFormats: false,
});

const validateTemplateManifest = ajv.compile(slideTemplateSchema);
const validateDeckDocument = ajv.compile(slideDeckSchema);
const dataValidatorCache = new WeakMap<object, ValidateFunction>();

function formatAjvErrors(
  errors: readonly ErrorObject[] | null | undefined,
): string {
  if (!errors || errors.length === 0) return "validation failed";
  return errors
    .map((err) => {
      const path = err.instancePath || "/";
      return `${path}: ${err.message ?? "invalid value"}`;
    })
    .join("; ");
}

function decodeInput(input: unknown): unknown {
  if (input instanceof Uint8Array) {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(input);
    return parseYaml(text);
  }
  if (typeof input === "string") {
    return parseYaml(input);
  }
  return input;
}

export function validateSlideData(
  template: SlideTemplateManifest,
  data: unknown,
): void {
  let validator = dataValidatorCache.get(template.schema);
  if (!validator) {
    try {
      validator = ajv.compile(template.schema);
    } catch (cause) {
      throw new Error(
        `Invalid JSON Schema in slide template "${template.id}": ${cause instanceof Error ? cause.message : String(cause)}`,
        { cause },
      );
    }
    dataValidatorCache.set(template.schema, validator);
  }
  if (!validator(data)) {
    throw new Error(
      `Invalid slide data for template "${template.id}": ${formatAjvErrors(validator.errors)}`,
    );
  }
}

export function parseSlideTemplate(input: unknown): SlideTemplateManifest {
  const value = decodeInput(input);
  if (!validateTemplateManifest(value)) {
    throw new Error(
      `Invalid slide template manifest: ${formatAjvErrors(validateTemplateManifest.errors)}`,
    );
  }
  const manifest = value as unknown as SlideTemplateManifest;
  if (!isSafeRelativePath(manifest.implementation.entry)) {
    throw new Error(
      `Invalid slide template "${manifest.id}": unsafe implementation.entry path "${manifest.implementation.entry}"`,
    );
  }
  for (const stylePath of manifest.implementation.styles ?? []) {
    if (!isSafeRelativePath(stylePath)) {
      throw new Error(
        `Invalid slide template "${manifest.id}": unsafe implementation.styles path "${stylePath}"`,
      );
    }
  }
  try {
    validateSlideData(manifest, manifest.example);
  } catch (cause) {
    throw new Error(
      `Invalid slide template "${manifest.id}": example failed schema validation: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
  return manifest;
}

export function parseSlideDeck(input: unknown): SlideDeckDocument {
  const value = decodeInput(input);
  if (!validateDeckDocument(value)) {
    throw new Error(
      `Invalid slide deck document: ${formatAjvErrors(validateDeckDocument.errors)}`,
    );
  }
  const deck = value as unknown as SlideDeckDocument;
  const seenSectionIds = new Set<string>();
  const seenSlideIds = new Set<string>();
  for (const section of deck.sections) {
    if (seenSectionIds.has(section.id)) {
      throw new Error(
        `Invalid slide deck document: duplicate section id "${section.id}"`,
      );
    }
    seenSectionIds.add(section.id);
    for (const slide of section.slides) {
      if (seenSlideIds.has(slide.id)) {
        throw new Error(
          `Invalid slide deck document: duplicate slide id "${slide.id}"`,
        );
      }
      seenSlideIds.add(slide.id);
    }
  }
  return deck;
}

export function flattenDeckSlides(
  deck: SlideDeckDocument,
): readonly FlattenedDeckSlide[] {
  let slideCount = 0;
  for (const section of deck.sections) {
    slideCount += section.slides.length;
  }
  const sectionCount = deck.sections.length;
  const flattened: FlattenedDeckSlide[] = [];
  let slideIndex = 0;
  for (const [sectionIndex, section] of deck.sections.entries()) {
    const sectionSlideCount = section.slides.length;
    for (const [slideIndexInSection, slide] of section.slides.entries()) {
      flattened.push({
        slide,
        section,
        slideIndex,
        slideCount,
        sectionIndex,
        sectionCount,
        slideIndexInSection,
        sectionSlideCount,
      });
      slideIndex += 1;
    }
  }
  return flattened;
}

export function stringifySlideTemplate(
  manifest: SlideTemplateManifest,
): string {
  return stringifyYaml(manifest);
}

export function stringifySlideDeck(deck: SlideDeckDocument): string {
  return stringifyYaml(deck);
}
