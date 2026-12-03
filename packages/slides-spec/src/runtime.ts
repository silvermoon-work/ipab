import { constants as vmConstants, runInThisContext } from "node:vm";
import * as React from "react";
import * as jsxRuntime from "react/jsx-runtime";
import { renderToStaticMarkup } from "react-dom/server";
import { normalizeAssetPath } from "./paths.js";
import { flattenDeckSlides, validateSlideData } from "./schemas.js";
import type { SlideDeckDocument, SlideTemplateManifest } from "./schemas.js";
import { buildThemeCss } from "./theme.js";

export interface SlideHostModules {
  readonly React: typeof React;
  readonly jsxRuntime: typeof jsxRuntime;
  readonly jsxDevRuntime?: Record<string, unknown>;
  readonly modules?: Readonly<Record<string, unknown>>;
}

export interface SlideRenderMeta {
  readonly slideId: string;
  readonly slideIndex: number;
  readonly slideCount: number;
  readonly deckTitle: string;
  readonly templateId: string;
  readonly sectionId?: string;
  readonly sectionTitle?: string;
  readonly sectionIndex?: number;
  readonly sectionCount?: number;
  readonly slideIndexInSection?: number;
  readonly sectionSlideCount?: number;
}

export interface SlideTemplateProps<TData = unknown> {
  readonly data: TData;
  readonly resolveAsset: (path: string) => string;
  readonly meta: SlideRenderMeta;
}

export type SlideTemplateComponent<TData = unknown> = React.ComponentType<
  SlideTemplateProps<TData>
>;

export type SlideTemplateFactory = (
  host: SlideHostModules,
) => SlideTemplateComponent;

export interface LoadedSlideTemplate {
  readonly manifest: SlideTemplateManifest;
  readonly component: SlideTemplateComponent;
  readonly styles: readonly string[];
}

export interface RenderedSlide {
  readonly id: string;
  readonly template: string;
  readonly sectionId: string;
  readonly sectionTitle: string;
  readonly html: string;
  readonly notes?: string;
}

export interface RenderedDeckResult {
  readonly sectionsHtml: string;
  readonly slides: readonly RenderedSlide[];
  readonly themeCss: string;
  readonly templateStyles: readonly {
    readonly templateId: string;
    readonly css: string;
  }[];
}

export interface RenderDeckSectionsOptions {
  readonly deck: SlideDeckDocument;
  readonly templates: ReadonlyMap<string, LoadedSlideTemplate>;
  readonly host: SlideHostModules;
  readonly resolveAsset?: (path: string) => string;
}

export function createDefaultHostModules(
  extraModules?: Readonly<Record<string, unknown>>,
): SlideHostModules {
  return {
    React,
    jsxRuntime,
    ...(extraModules !== undefined ? { modules: extraModules } : {}),
  };
}

const dynamicImport = runInThisContext("(specifier) => import(specifier)", {
  importModuleDynamically: vmConstants.USE_MAIN_CONTEXT_DEFAULT_LOADER,
}) as (specifier: string) => Promise<{ default?: unknown }>;

export async function loadSlideTemplateFromSource(
  sourceCode: string,
  host: SlideHostModules,
): Promise<SlideTemplateComponent> {
  const encoded = Buffer.from(sourceCode, "utf8").toString("base64");
  const dataUrl = `data:text/javascript;base64,${encoded}`;
  const mod = await dynamicImport(dataUrl);
  if (typeof mod.default !== "function") {
    throw new Error(
      "Slide template module must default-export a factory function",
    );
  }
  const factory = mod.default as SlideTemplateFactory;
  const component = factory(host);
  if (typeof component !== "function") {
    throw new Error(
      "Slide template factory must return a React component function",
    );
  }
  return component;
}

export function renderSlideToHtml(
  component: SlideTemplateComponent,
  props: SlideTemplateProps,
  host: SlideHostModules,
): string {
  return renderToStaticMarkup(host.React.createElement(component, props));
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

export function renderDeckSections(
  options: RenderDeckSectionsOptions,
): RenderedDeckResult {
  const { deck, templates, host } = options;
  const resolveAsset = options.resolveAsset ?? normalizeAssetPath;
  const renderedSlides: RenderedSlide[] = [];
  const sectionParts: string[] = [];
  const seenTemplates = new Set<string>();
  const templateStyles: {
    readonly templateId: string;
    readonly css: string;
  }[] = [];

  const flattened = flattenDeckSlides(deck);
  for (const entry of flattened) {
    const {
      slide,
      section,
      slideIndex,
      slideCount,
      sectionIndex,
      sectionCount,
      slideIndexInSection,
      sectionSlideCount,
    } = entry;
    const template = templates.get(slide.template);
    if (!template) {
      throw new Error(
        `Slide "${slide.id}" references missing template "${slide.template}"`,
      );
    }
    validateSlideData(template.manifest, slide.data);

    if (!seenTemplates.has(slide.template)) {
      seenTemplates.add(slide.template);
      const css = template.styles.join("\n").trim();
      if (css) {
        templateStyles.push({ templateId: slide.template, css });
      }
    }

    const meta: SlideRenderMeta = {
      slideId: slide.id,
      slideIndex,
      slideCount,
      deckTitle: deck.title,
      templateId: template.manifest.id,
      sectionId: section.id,
      sectionTitle: section.title,
      sectionIndex,
      sectionCount,
      slideIndexInSection,
      sectionSlideCount,
    };
    const innerHtml = renderSlideToHtml(
      template.component,
      { data: slide.data, resolveAsset, meta },
      host,
    );
    const notesHtml =
      slide.notes !== undefined
        ? `<aside class="notes">${escapeHtml(slide.notes)}</aside>`
        : "";
    const sectionHtml = `<section data-slide-id="${escapeHtml(slide.id)}" data-template="${escapeHtml(slide.template)}" data-section-id="${escapeHtml(section.id)}" data-section-title="${escapeHtml(section.title)}"><div class="ipab-slide-canvas">${innerHtml}</div>${notesHtml}</section>`;

    sectionParts.push(sectionHtml);
    renderedSlides.push({
      id: slide.id,
      template: slide.template,
      sectionId: section.id,
      sectionTitle: section.title,
      html: sectionHtml,
      ...(slide.notes !== undefined ? { notes: slide.notes } : {}),
    });
  }

  return {
    sectionsHtml: sectionParts.join("\n"),
    slides: renderedSlides,
    themeCss: buildThemeCss(deck.theme),
    templateStyles,
  };
}
