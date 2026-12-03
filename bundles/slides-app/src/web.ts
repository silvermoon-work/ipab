import type { OpenSession } from "@ipab/open-sdk";
import { defineWebAppMethod } from "@ipab/web-app";
import { z } from "zod";
import {
  readDeckOutputSchema,
  renderDeckOutputSchema,
  slidesModel,
  stripUndefinedReveal,
  templateSummarySchema,
} from "./model.js";
import {
  buildStandaloneHtml,
  readBundleAsset,
  resolveDeckAssets,
  type CachedAsset,
  type RenderedDeckPayload,
} from "./render.js";

const deckOutlineSlideSchema = z
  .object({
    id: z.string().min(1),
    template: z.string().min(1),
    plan: z.string().optional(),
    globalIndex: z.number().int().nonnegative(),
  })
  .strict();

const deckOutlineSectionSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1),
    description: z.string().optional(),
    plan: z.string().optional(),
    slides: z.array(deckOutlineSlideSchema),
  })
  .strict();

const deckStateResponseSchema = renderDeckOutputSchema
  .extend({
    description: z.string().optional(),
    plan: z.string().optional(),
    sections: z.array(deckOutlineSectionSchema),
    templates: z.array(templateSummarySchema),
  })
  .strict();

const readAssetRequestSchema = z
  .object({
    path: z.string().min(1),
  })
  .strict();

const readAssetResponseSchema = z
  .object({
    path: z.string().min(1),
    mimeType: z.string().min(1),
    base64: z.string(),
    dataUri: z.string().min(1),
  })
  .strict();

const savedSnapshotResponseSchema = z
  .object({
    bundleCid: z.string().min(1),
    revision: z.number().int().nonnegative(),
  })
  .strict();

const exportHtmlResponseSchema = z
  .object({
    filename: z.string().min(1),
    html: z.string().min(1),
  })
  .strict();

function slugifyFilename(title: string): string {
  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `${slug || "slides-deck"}.html`;
}

export function slidesWeb(session: OpenSession<unknown>) {
  const assetCache = new Map<string, CachedAsset>();

  async function renderWithAssets(signal?: AbortSignal): Promise<{
    readonly rendered: RenderedDeckPayload;
  }> {
    const model = slidesModel.parse(session.model);
    const assetMap = await resolveDeckAssets(
      session.bundle,
      model,
      assetCache,
      signal,
    );
    const raw = renderDeckOutputSchema.parse(
      await session.invoke(
        "renderDeck",
        { revision: session.revision, assetMap },
        signal,
      ),
    );
    const rendered: RenderedDeckPayload = {
      title: raw.title,
      revision: raw.revision,
      reveal: stripUndefinedReveal(raw.reveal),
      themeCss: raw.themeCss,
      templateStyles: raw.templateStyles,
      sectionsHtml: raw.sectionsHtml,
      slides: raw.slides.map((slide) => ({
        id: slide.id,
        template: slide.template,
        sectionId: slide.sectionId,
        sectionTitle: slide.sectionTitle,
        html: slide.html,
        ...(slide.notes !== undefined ? { notes: slide.notes } : {}),
      })),
    };
    return { rendered };
  }

  return {
    frontendRoot: "resources/web",
    handlers: {
      getDeckState: defineWebAppMethod({
        request: z.null(),
        response: z.json(),
        async handle(_input, { signal }) {
          const { rendered } = await renderWithAssets(signal);
          const read = readDeckOutputSchema.parse(
            await session.invoke("readDeck", {}, signal),
          );
          let globalIndex = 0;
          const sections = read.deck.sections.map((section) => ({
            id: section.id,
            title: section.title,
            ...(section.description !== undefined
              ? { description: section.description }
              : {}),
            ...(section.plan !== undefined ? { plan: section.plan } : {}),
            slides: section.slides.map((slide) => {
              const current = globalIndex;
              globalIndex += 1;
              return {
                id: slide.id,
                template: slide.template,
                ...(slide.plan !== undefined ? { plan: slide.plan } : {}),
                globalIndex: current,
              };
            }),
          }));
          const payload = deckStateResponseSchema.parse({
            ...rendered,
            ...(read.deck.description !== undefined
              ? { description: read.deck.description }
              : {}),
            ...(read.deck.plan !== undefined ? { plan: read.deck.plan } : {}),
            sections,
            templates: read.templates,
          });
          return z.json().parse(payload);
        },
      }),
      readAsset: defineWebAppMethod({
        request: readAssetRequestSchema,
        response: readAssetResponseSchema,
        async handle(input, { signal }) {
          const asset = await readBundleAsset(
            session.bundle,
            input.path,
            assetCache,
            signal,
          );
          return {
            path: asset.path,
            mimeType: asset.mimeType,
            base64: asset.base64,
            dataUri: asset.dataUri,
          };
        },
      }),
      checkpoint: defineWebAppMethod({
        request: z.null(),
        response: savedSnapshotResponseSchema,
        async handle(_input, { signal }) {
          const saved = await session.checkpoint({ signal });
          return {
            bundleCid: saved.bundleCid,
            revision: saved.revision,
          };
        },
      }),
      finish: defineWebAppMethod({
        request: z.null(),
        response: savedSnapshotResponseSchema,
        async handle(_input, { signal }) {
          const outcome = await session.finish({ signal });
          if (outcome.status !== "finished") {
            throw new Error(`Session ended with status "${outcome.status}"`);
          }
          return {
            bundleCid: outcome.bundleCid,
            revision: outcome.revision,
          };
        },
      }),
      exportHtml: defineWebAppMethod({
        request: z.null(),
        response: exportHtmlResponseSchema,
        async handle(_input, { signal }) {
          const { rendered } = await renderWithAssets(signal);
          return {
            filename: slugifyFilename(rendered.title),
            html: buildStandaloneHtml(rendered),
          };
        },
      }),
    },
  };
}
