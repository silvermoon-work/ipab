import {
  defineAction,
  defineEditor,
  defineFormat,
  defineOpenApp,
} from "@ipab/open-sdk";
import {
  discoverMountedTemplates,
  isSafeRelativePath,
  parseSlideDeck,
  parseSlideTemplate,
  slideDeckType,
  stringifySlideDeck,
  validateSlideData,
  type SlideDeckDocument,
  type SlideDeckItem,
} from "@ipab/slides-spec";
import YAML from "yaml";
import { slidesMcp } from "./mcp.js";
import {
  deleteSlideInputSchema,
  emptyInputSchema,
  listTemplateSummaries,
  listTemplatesOutputSchema,
  MAX_TEXT_FILE_BYTES,
  readBoundedText,
  readDeckOutputSchema,
  renderDeckInputSchema,
  renderDeckOutputSchema,
  reorderSlidesInputSchema,
  slideDeckDocumentSchema,
  slidesModel,
  stripUndefinedReveal,
  stripUndefinedTheme,
  updateDeckMetaInputSchema,
  upsertSlideInputSchema,
  validateDeckSlides,
  type MountedTemplateEntry,
} from "./model.js";
import {
  getHostModules,
  loadCachedTemplateComponent,
  renderModelDeck,
} from "./render.js";
import { slidesWeb } from "./web.js";

export { supportedTypes } from "@ipab/open-sdk";

export const slideDeckFormat = defineFormat({
  type: slideDeckType,
  model: slidesModel,
  async load(bundle, { signal }) {
    signal?.throwIfAborted();
    const deckText = await readBoundedText(
      await bundle.readFile(bundle.manifest.entry, signal ? { signal } : {}),
      MAX_TEXT_FILE_BYTES,
      `Deck entry "${bundle.manifest.entry}"`,
      signal,
    );
    const deck = parseSlideDeck(YAML.parse(deckText) as unknown);

    const aliases = discoverMountedTemplates(bundle.files);
    const host = getHostModules();
    const templates: Record<string, MountedTemplateEntry> = {};

    for (const alias of aliases) {
      signal?.throwIfAborted();
      const manifestPath = `templates/${alias}/template.yaml`;
      const manifestText = await readBoundedText(
        await bundle.readFile(manifestPath, signal ? { signal } : {}),
        MAX_TEXT_FILE_BYTES,
        `Template manifest "${manifestPath}"`,
        signal,
      );
      const manifest = parseSlideTemplate(YAML.parse(manifestText) as unknown);

      if (!isSafeRelativePath(manifest.implementation.entry)) {
        throw new Error(
          `Template "${alias}" has unsafe entry path "${manifest.implementation.entry}"`,
        );
      }
      const entryPath = `templates/${alias}/${manifest.implementation.entry}`;
      const sourceCode = await readBoundedText(
        await bundle.readFile(entryPath, signal ? { signal } : {}),
        MAX_TEXT_FILE_BYTES,
        `Template entry "${entryPath}"`,
        signal,
      );

      const styles: string[] = [];
      for (const styleRel of manifest.implementation.styles ?? []) {
        if (!isSafeRelativePath(styleRel)) {
          throw new Error(
            `Template "${alias}" has unsafe style path "${styleRel}"`,
          );
        }
        const stylePath = `templates/${alias}/${styleRel}`;
        const css = await readBoundedText(
          await bundle.readFile(stylePath, signal ? { signal } : {}),
          MAX_TEXT_FILE_BYTES,
          `Template style "${stylePath}"`,
          signal,
        );
        styles.push(css);
      }

      await loadCachedTemplateComponent(sourceCode, host);

      templates[alias] = {
        alias,
        manifest,
        sourceCode,
        styles,
      };
    }

    validateDeckSlides(deck, templates);
    return { deck, templates };
  },
  save(model, { bundle, signal }) {
    signal?.throwIfAborted();
    validateDeckSlides(model.deck, model.templates);
    const yaml = stringifySlideDeck(model.deck);
    const encoded = new TextEncoder().encode(yaml);
    if (encoded.byteLength > MAX_TEXT_FILE_BYTES) {
      throw new Error(
        `Serialized deck entry exceeds ${MAX_TEXT_FILE_BYTES} bytes`,
      );
    }
    return { [bundle.manifest.entry]: encoded };
  },
});

export const readDeck = defineAction({
  kind: "read",
  model: slidesModel,
  input: emptyInputSchema,
  output: readDeckOutputSchema,
  run: ({ model }) => ({
    deck: model.deck,
    templates: listTemplateSummaries(model.templates),
  }),
});

export const renderDeck = defineAction({
  kind: "read",
  model: slidesModel,
  input: renderDeckInputSchema,
  output: renderDeckOutputSchema,
  run: async ({ model, input }) =>
    renderModelDeck(model, {
      ...(input.revision !== undefined ? { revision: input.revision } : {}),
      ...(input.assetMap !== undefined ? { assetMap: input.assetMap } : {}),
    }),
});

export const listTemplates = defineAction({
  kind: "read",
  model: slidesModel,
  input: emptyInputSchema,
  output: listTemplatesOutputSchema,
  run: ({ model }) => ({
    templates: listTemplateSummaries(model.templates),
  }),
});

export const updateDeckMeta = defineAction({
  kind: "write",
  model: slidesModel,
  input: updateDeckMetaInputSchema,
  output: slideDeckDocumentSchema,
  run: ({ model, input }) => {
    const current = model.deck;
    const nextTitle = input.title ?? current.title;
    const nextDescription =
      input.description === undefined
        ? current.description
        : input.description === null
          ? undefined
          : input.description;
    const nextTheme =
      input.theme === undefined
        ? current.theme
        : input.theme === null
          ? undefined
          : stripUndefinedTheme(input.theme);
    const nextReveal =
      input.reveal === undefined
        ? current.reveal
        : input.reveal === null
          ? undefined
          : stripUndefinedReveal(input.reveal);

    const nextDeck: SlideDeckDocument = parseSlideDeck({
      version: current.version,
      title: nextTitle,
      ...(nextDescription !== undefined
        ? { description: nextDescription }
        : {}),
      ...(nextTheme !== undefined ? { theme: nextTheme } : {}),
      ...(nextReveal !== undefined ? { reveal: nextReveal } : {}),
      slides: current.slides,
    });

    model.deck = nextDeck;
    return nextDeck;
  },
});

export const upsertSlide = defineAction({
  kind: "write",
  model: slidesModel,
  input: upsertSlideInputSchema,
  output: slideDeckDocumentSchema,
  run: ({ model, input }) => {
    const template = model.templates[input.template];
    if (!template) {
      throw new Error(`Template "${input.template}" is not mounted in bundle`);
    }
    validateSlideData(template.manifest, input.data);

    const nextSlide: SlideDeckItem = {
      id: input.id,
      template: input.template,
      ...(input.notes !== undefined ? { notes: input.notes } : {}),
      data: input.data,
    };

    const slides = [...model.deck.slides];
    const existingIndex = slides.findIndex((slide) => slide.id === input.id);
    if (existingIndex >= 0) {
      if (input.index === undefined) {
        slides[existingIndex] = nextSlide;
      } else {
        slides.splice(existingIndex, 1);
        const targetIndex = Math.min(input.index, slides.length);
        slides.splice(targetIndex, 0, nextSlide);
      }
    } else if (input.index !== undefined) {
      const targetIndex = Math.min(input.index, slides.length);
      slides.splice(targetIndex, 0, nextSlide);
    } else {
      slides.push(nextSlide);
    }

    const nextDeck = parseSlideDeck({
      ...model.deck,
      slides,
    });
    model.deck = nextDeck;
    return nextDeck;
  },
});

export const deleteSlide = defineAction({
  kind: "write",
  model: slidesModel,
  input: deleteSlideInputSchema,
  output: slideDeckDocumentSchema,
  run: ({ model, input }) => {
    const index = model.deck.slides.findIndex((slide) => slide.id === input.id);
    if (index < 0) {
      throw new Error(`Slide "${input.id}" not found`);
    }
    const slides = model.deck.slides.filter((slide) => slide.id !== input.id);
    const nextDeck = parseSlideDeck({
      ...model.deck,
      slides,
    });
    model.deck = nextDeck;
    return nextDeck;
  },
});

export const reorderSlides = defineAction({
  kind: "write",
  model: slidesModel,
  input: reorderSlidesInputSchema,
  output: slideDeckDocumentSchema,
  run: ({ model, input }) => {
    const existing = model.deck.slides;
    if (input.ids.length !== existing.length) {
      throw new Error(
        `reorderSlides requires exact permutation of ${existing.length} slide ids, got ${input.ids.length}`,
      );
    }
    const byId = new Map(existing.map((slide) => [slide.id, slide]));
    const seen = new Set<string>();
    const reordered: SlideDeckItem[] = [];
    for (const id of input.ids) {
      if (seen.has(id)) {
        throw new Error(`Duplicate slide id "${id}" in reorderSlides`);
      }
      const slide = byId.get(id);
      if (!slide) {
        throw new Error(`Unknown slide id "${id}" in reorderSlides`);
      }
      seen.add(id);
      reordered.push(slide);
    }
    const nextDeck = parseSlideDeck({
      ...model.deck,
      slides: reordered,
    });
    model.deck = nextDeck;
    return nextDeck;
  },
});

export const slidesEditor = defineEditor({
  id: "slides",
  model: slidesModel,
  formats: [slideDeckFormat],
  actions: {
    readDeck,
    renderDeck,
    listTemplates,
    updateDeckMeta,
    upsertSlide,
    deleteSlide,
    reorderSlides,
  },
  web: slidesWeb,
  mcp: slidesMcp,
});

export const slidesApp = defineOpenApp({ editors: [slidesEditor] });
