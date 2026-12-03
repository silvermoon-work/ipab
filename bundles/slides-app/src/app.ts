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
  type SlideDeckSection,
} from "@ipab/slides-spec";
import YAML from "yaml";
import { slidesMcp } from "./mcp.js";
import {
  applyExactPermutation,
  deleteSectionInputSchema,
  deleteSlideInputSchema,
  emptyInputSchema,
  listTemplateSummaries,
  listTemplatesOutputSchema,
  MAX_TEXT_FILE_BYTES,
  readBoundedText,
  readDeckOutputSchema,
  renderDeckInputSchema,
  renderDeckOutputSchema,
  reorderSectionsInputSchema,
  reorderSlidesInputSchema,
  resolveOptionalField,
  slideDeckDocumentSchema,
  slidesModel,
  stripUndefinedReveal,
  stripUndefinedTheme,
  updateDeckMetaInputSchema,
  upsertSectionInputSchema,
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
    const nextDescription = resolveOptionalField(
      current.description,
      input.description,
    );
    const nextPlan = resolveOptionalField(current.plan, input.plan);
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
      ...(nextPlan !== undefined ? { plan: nextPlan } : {}),
      ...(nextTheme !== undefined ? { theme: nextTheme } : {}),
      ...(nextReveal !== undefined ? { reveal: nextReveal } : {}),
      sections: current.sections,
    });

    model.deck = nextDeck;
    return nextDeck;
  },
});

export const upsertSection = defineAction({
  kind: "write",
  model: slidesModel,
  input: upsertSectionInputSchema,
  output: slideDeckDocumentSchema,
  run: ({ model, input }) => {
    const sections = [...model.deck.sections];
    const existingIndex = sections.findIndex(
      (section) => section.id === input.id,
    );
    const existing = existingIndex >= 0 ? sections[existingIndex] : undefined;

    const nextDescription = resolveOptionalField(
      existing?.description,
      input.description,
    );
    const nextPlan = resolveOptionalField(existing?.plan, input.plan);

    const nextSection: SlideDeckSection = {
      id: input.id,
      title: input.title,
      ...(nextDescription !== undefined
        ? { description: nextDescription }
        : {}),
      ...(nextPlan !== undefined ? { plan: nextPlan } : {}),
      slides: existing ? existing.slides : [],
    };

    if (existingIndex >= 0) {
      if (input.index === undefined) {
        sections[existingIndex] = nextSection;
      } else {
        sections.splice(existingIndex, 1);
        const targetIndex = Math.min(input.index, sections.length);
        sections.splice(targetIndex, 0, nextSection);
      }
    } else if (input.index !== undefined) {
      const targetIndex = Math.min(input.index, sections.length);
      sections.splice(targetIndex, 0, nextSection);
    } else {
      sections.push(nextSection);
    }

    const nextDeck = parseSlideDeck({
      ...model.deck,
      sections,
    });
    model.deck = nextDeck;
    return nextDeck;
  },
});

export const deleteSection = defineAction({
  kind: "write",
  model: slidesModel,
  input: deleteSectionInputSchema,
  output: slideDeckDocumentSchema,
  run: ({ model, input }) => {
    const existing = model.deck.sections.find(
      (section) => section.id === input.id,
    );
    if (!existing) {
      throw new Error(`Section "${input.id}" not found`);
    }
    if (existing.slides.length > 0 && input.force !== true) {
      throw new Error(
        `Section "${input.id}" is not empty (${existing.slides.length} slides); pass force: true to delete it and its slides`,
      );
    }
    const sections = model.deck.sections.filter(
      (section) => section.id !== input.id,
    );
    const nextDeck = parseSlideDeck({
      ...model.deck,
      sections,
    });
    model.deck = nextDeck;
    return nextDeck;
  },
});

export const reorderSections = defineAction({
  kind: "write",
  model: slidesModel,
  input: reorderSectionsInputSchema,
  output: slideDeckDocumentSchema,
  run: ({ model, input }) => {
    const reordered = applyExactPermutation(
      model.deck.sections,
      input.ids,
      "section",
    );
    const nextDeck = parseSlideDeck({
      ...model.deck,
      sections: reordered,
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

    let existingSectionIndex = -1;
    let existingSlideIndex = -1;
    for (const [secIdx, section] of model.deck.sections.entries()) {
      const idx = section.slides.findIndex((slide) => slide.id === input.id);
      if (idx >= 0) {
        existingSectionIndex = secIdx;
        existingSlideIndex = idx;
        break;
      }
    }

    const existingSlide =
      existingSectionIndex >= 0
        ? model.deck.sections[existingSectionIndex]!.slides[existingSlideIndex]
        : undefined;

    const targetSectionId =
      existingSectionIndex >= 0
        ? (input.sectionId ?? model.deck.sections[existingSectionIndex]!.id)
        : input.sectionId;

    if (!targetSectionId) {
      throw new Error(
        `sectionId is required when creating a new slide "${input.id}"`,
      );
    }

    const targetSectionIndex = model.deck.sections.findIndex(
      (section) => section.id === targetSectionId,
    );
    if (targetSectionIndex < 0) {
      throw new Error(`Section "${targetSectionId}" not found`);
    }

    const nextNotes = resolveOptionalField(existingSlide?.notes, input.notes);
    const nextPlan = resolveOptionalField(existingSlide?.plan, input.plan);

    const nextSlide: SlideDeckItem = {
      id: input.id,
      template: input.template,
      ...(nextNotes !== undefined ? { notes: nextNotes } : {}),
      ...(nextPlan !== undefined ? { plan: nextPlan } : {}),
      data: input.data,
    };

    const sections = model.deck.sections.map((section) => ({
      ...section,
      slides: [...section.slides],
    }));

    if (existingSectionIndex >= 0) {
      if (existingSectionIndex === targetSectionIndex) {
        const targetSlides = sections[targetSectionIndex]!.slides;
        if (input.index === undefined) {
          targetSlides[existingSlideIndex] = nextSlide;
        } else {
          targetSlides.splice(existingSlideIndex, 1);
          const insertIndex = Math.min(input.index, targetSlides.length);
          targetSlides.splice(insertIndex, 0, nextSlide);
        }
      } else {
        sections[existingSectionIndex]!.slides.splice(existingSlideIndex, 1);
        const targetSlides = sections[targetSectionIndex]!.slides;
        if (input.index !== undefined) {
          const insertIndex = Math.min(input.index, targetSlides.length);
          targetSlides.splice(insertIndex, 0, nextSlide);
        } else {
          targetSlides.push(nextSlide);
        }
      }
    } else {
      const targetSlides = sections[targetSectionIndex]!.slides;
      if (input.index !== undefined) {
        const insertIndex = Math.min(input.index, targetSlides.length);
        targetSlides.splice(insertIndex, 0, nextSlide);
      } else {
        targetSlides.push(nextSlide);
      }
    }

    const nextDeck = parseSlideDeck({
      ...model.deck,
      sections,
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
    const exists = model.deck.sections.some((section) =>
      section.slides.some((slide) => slide.id === input.id),
    );
    if (!exists) {
      throw new Error(`Slide "${input.id}" not found`);
    }
    const sections = model.deck.sections.map((section) => ({
      ...section,
      slides: section.slides.filter((slide) => slide.id !== input.id),
    }));
    const nextDeck = parseSlideDeck({
      ...model.deck,
      sections,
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
    const sectionIndex = model.deck.sections.findIndex(
      (section) => section.id === input.sectionId,
    );
    if (sectionIndex < 0) {
      throw new Error(`Section "${input.sectionId}" not found`);
    }
    const targetSection = model.deck.sections[sectionIndex]!;
    const reorderedSlides = applyExactPermutation(
      targetSection.slides,
      input.ids,
      "slide",
    );
    const sections = model.deck.sections.map((section, idx) =>
      idx === sectionIndex ? { ...section, slides: reorderedSlides } : section,
    );
    const nextDeck = parseSlideDeck({
      ...model.deck,
      sections,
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
    upsertSection,
    deleteSection,
    reorderSections,
    upsertSlide,
    deleteSlide,
    reorderSlides,
  },
  web: slidesWeb,
  mcp: slidesMcp,
});

export const slidesApp = defineOpenApp({ editors: [slidesEditor] });
