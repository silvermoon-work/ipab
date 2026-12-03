export {
  isSafeRelativePath,
  normalizeAssetPath,
  discoverMountedTemplates,
} from "./paths.js";

export {
  SLIDE_TEMPLATE_PROTOCOL_VERSION,
  SLIDE_DECK_PROTOCOL_VERSION,
  slideTemplateType,
  slideDeckType,
  parseSlideTemplate,
  parseSlideDeck,
  flattenDeckSlides,
  validateSlideData,
  stringifySlideTemplate,
  stringifySlideDeck,
} from "./schemas.js";

export type {
  SlideTemplateRuntime,
  SlideTemplateImplementation,
  SlideTemplateManifest,
  SlideThemeTokens,
  SlideRevealTransition,
  SlideRevealConfig,
  SlideDeckItem,
  SlideDeckSection,
  SlideDeckDocument,
  FlattenedDeckSlide,
} from "./schemas.js";

export {
  DEFAULT_THEME_TOKENS,
  DARK_THEME_TOKENS,
  buildThemeCss,
} from "./theme.js";

export {
  createDefaultHostModules,
  loadSlideTemplateFromSource,
  renderSlideToHtml,
  renderDeckSections,
} from "./runtime.js";

export type {
  SlideHostModules,
  SlideRenderMeta,
  SlideTemplateProps,
  SlideTemplateComponent,
  SlideTemplateFactory,
  LoadedSlideTemplate,
  RenderedSlide,
  RenderedDeckResult,
  RenderDeckSectionsOptions,
} from "./runtime.js";
