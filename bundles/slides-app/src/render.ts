import type { OpenBundleReader } from "@ipab/open-sdk";
import {
  createDefaultHostModules,
  flattenDeckSlides,
  loadSlideTemplateFromSource,
  normalizeAssetPath,
  renderDeckSections,
  type LoadedSlideTemplate,
  type SlideHostModules,
  type SlideRevealConfig,
  type SlideTemplateComponent,
} from "@ipab/slides-spec";
import {
  MAX_ASSET_FILE_BYTES,
  mimeTypeForPath,
  readBoundedBytes,
  type SlidesWorkingModel,
} from "./model.js";

const componentCache = new Map<string, Promise<SlideTemplateComponent>>();

export function getHostModules(): SlideHostModules {
  return createDefaultHostModules();
}

export async function loadCachedTemplateComponent(
  sourceCode: string,
  host: SlideHostModules,
): Promise<SlideTemplateComponent> {
  let pending = componentCache.get(sourceCode);
  if (!pending) {
    pending = loadSlideTemplateFromSource(sourceCode, host).catch(
      (error: unknown) => {
        componentCache.delete(sourceCode);
        throw error;
      },
    );
    componentCache.set(sourceCode, pending);
  }
  return pending;
}

export interface RenderedDeckPayload {
  readonly title: string;
  readonly revision: number;
  readonly reveal: SlideRevealConfig;
  readonly themeCss: string;
  readonly templateStyles: readonly {
    readonly templateId: string;
    readonly css: string;
  }[];
  readonly sectionsHtml: string;
  readonly slides: readonly {
    readonly id: string;
    readonly template: string;
    readonly sectionId: string;
    readonly sectionTitle: string;
    readonly html: string;
    readonly notes?: string;
  }[];
}

export async function renderModelDeck(
  model: SlidesWorkingModel,
  options: {
    readonly revision?: number;
    readonly assetMap?: Readonly<Record<string, string>>;
  } = {},
): Promise<RenderedDeckPayload> {
  const host = getHostModules();
  const loadedTemplates = new Map<string, LoadedSlideTemplate>();
  for (const [alias, entry] of Object.entries(model.templates)) {
    const component = await loadCachedTemplateComponent(entry.sourceCode, host);
    loadedTemplates.set(alias, {
      manifest: entry.manifest,
      component,
      styles: entry.styles,
    });
  }

  const assetMap = options.assetMap ?? {};
  const resolveAsset = (rawPath: string): string => {
    const normalized = normalizeAssetPath(rawPath);
    return assetMap[normalized] ?? normalized;
  };

  const rendered = renderDeckSections({
    deck: model.deck,
    templates: loadedTemplates,
    host,
    resolveAsset,
  });

  return {
    title: model.deck.title,
    revision: options.revision ?? 0,
    reveal: model.deck.reveal ?? {},
    themeCss: rendered.themeCss,
    templateStyles: rendered.templateStyles,
    sectionsHtml: rendered.sectionsHtml,
    slides: rendered.slides,
  };
}

function collectCandidatePaths(value: unknown, out: Set<string>): void {
  if (typeof value === "string") {
    try {
      out.add(normalizeAssetPath(value));
    } catch {
      // Non-path strings (URLs, sentences, etc.) are ignored.
    }
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectCandidatePaths(item, out);
    }
    return;
  }
  if (value && typeof value === "object") {
    for (const child of Object.values(value as Record<string, unknown>)) {
      collectCandidatePaths(child, out);
    }
  }
}

export interface CachedAsset {
  readonly path: string;
  readonly mimeType: string;
  readonly base64: string;
  readonly dataUri: string;
}

export async function readBundleAsset(
  bundle: OpenBundleReader,
  rawPath: string,
  cache: Map<string, CachedAsset>,
  signal?: AbortSignal,
): Promise<CachedAsset> {
  const normalized = normalizeAssetPath(rawPath);
  const existing = cache.get(normalized);
  if (existing) {
    return existing;
  }
  if (!bundle.files.includes(normalized)) {
    throw new Error(`Asset not found in bundle: ${normalized}`);
  }
  const bytes = await readBoundedBytes(
    await bundle.readFile(normalized, signal ? { signal } : {}),
    MAX_ASSET_FILE_BYTES,
    `Asset "${normalized}"`,
    signal,
  );
  const mimeType = mimeTypeForPath(normalized);
  const base64 = Buffer.from(bytes).toString("base64");
  const entry: CachedAsset = {
    path: normalized,
    mimeType,
    base64,
    dataUri: `data:${mimeType};base64,${base64}`,
  };
  cache.set(normalized, entry);
  return entry;
}

export function encodeBundleResourceUrl(
  normalizedPath: string,
  revision: number,
): string {
  const encoded = normalizedPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
  return `/resources/bundle/${encoded}?rev=${revision}`;
}

export function resolveDeckAssetUrls(
  bundle: OpenBundleReader,
  model: SlidesWorkingModel,
  revision: number,
): Record<string, string> {
  const candidates = new Set<string>();
  for (const { slide } of flattenDeckSlides(model.deck)) {
    collectCandidatePaths(slide.data, candidates);
  }
  const bundleFileSet = new Set(bundle.files);
  const assetMap: Record<string, string> = {};
  for (const path of candidates) {
    if (!bundleFileSet.has(path)) continue;
    assetMap[path] = encodeBundleResourceUrl(path, revision);
  }
  return assetMap;
}

export async function resolveDeckAssets(
  bundle: OpenBundleReader,
  model: SlidesWorkingModel,
  cache: Map<string, CachedAsset>,
  signal?: AbortSignal,
): Promise<Record<string, string>> {
  const candidates = new Set<string>();
  for (const { slide } of flattenDeckSlides(model.deck)) {
    collectCandidatePaths(slide.data, candidates);
  }
  const bundleFileSet = new Set(bundle.files);
  const assetMap: Record<string, string> = {};
  for (const path of candidates) {
    if (!bundleFileSet.has(path)) continue;
    const loaded = await readBundleAsset(bundle, path, cache, signal);
    assetMap[path] = loaded.dataUri;
  }
  return assetMap;
}

export function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function escapeStyleContent(css: string): string {
  return css.replaceAll("</style", "<\\/style");
}

export function buildStandaloneHtml(rendered: RenderedDeckPayload): string {
  const templateCss = rendered.templateStyles
    .map((item) => `/* template: ${item.templateId} */\n${item.css}`)
    .join("\n\n");

  const width = rendered.reveal.width ?? 1280;
  const height = rendered.reveal.height ?? 720;

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>${escapeHtml(rendered.title)}</title>
  <style id="ipab-theme-css">${escapeStyleContent(rendered.themeCss)}</style>
  <style id="ipab-template-css">${escapeStyleContent(templateCss)}</style>
  <style id="ipab-standalone-shell">
    *, *::before, *::after { box-sizing: border-box; }
    html, body {
      margin: 0;
      padding: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
      background: var(--slide-bg, #0f172a);
      color: var(--slide-fg, #f8fafc);
      font-family: var(--slide-font-body, system-ui, sans-serif);
    }
    .standalone-stage {
      position: relative;
      width: 100vw;
      height: 100vh;
      display: flex;
      align-items: center;
      justify-content: center;
      overflow: hidden;
    }
    .standalone-slides {
      position: relative;
      width: ${width}px;
      height: ${height}px;
      transform-origin: center center;
    }
    .standalone-slides > section {
      display: none;
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
      overflow: hidden;
    }
    .standalone-slides > section.active {
      display: block;
    }
    .standalone-slides > section .ipab-slide-canvas {
      width: 100%;
      height: 100%;
    }
    .standalone-slides > section aside.notes {
      display: none;
    }
    .standalone-controls {
      position: fixed;
      right: 16px;
      bottom: 14px;
      display: flex;
      align-items: center;
      gap: 8px;
      padding: 6px 10px;
      border-radius: 999px;
      background: rgba(15, 23, 42, 0.72);
      color: #f8fafc;
      font-size: 13px;
      backdrop-filter: blur(8px);
      z-index: 20;
    }
    .standalone-controls button {
      border: 1px solid rgba(255, 255, 255, 0.25);
      background: transparent;
      color: inherit;
      border-radius: 6px;
      padding: 3px 8px;
      cursor: pointer;
    }
    .standalone-notes {
      position: fixed;
      left: 16px;
      bottom: 14px;
      max-width: 480px;
      padding: 10px 14px;
      border-radius: 8px;
      background: rgba(15, 23, 42, 0.88);
      color: #f8fafc;
      font-size: 13px;
      line-height: 1.5;
      z-index: 20;
      white-space: pre-wrap;
    }
    .standalone-progress {
      position: fixed;
      left: 0;
      right: 0;
      bottom: 0;
      height: 3px;
      background: rgba(255, 255, 255, 0.12);
      z-index: 20;
    }
    .standalone-progress-bar {
      height: 100%;
      width: 0%;
      background: var(--slide-primary, #38bdf8);
      transition: width 180ms ease;
    }
  </style>
</head>
<body>
  <main class="standalone-stage">
    <div id="slides" class="standalone-slides">
${rendered.sectionsHtml}
    </div>
  </main>
  <aside id="notes-panel" class="standalone-notes" hidden></aside>
  <nav class="standalone-controls" aria-label="Slide navigation">
    <button type="button" id="prev">Prev</button>
    <span id="counter">1 / 1</span>
    <button type="button" id="next">Next</button>
    <button type="button" id="notes-toggle">Notes (S)</button>
  </nav>
  <div class="standalone-progress"><div id="progress" class="standalone-progress-bar"></div></div>
  <script>
    (function () {
      var container = document.getElementById("slides");
      var sections = Array.prototype.slice.call(container.querySelectorAll(":scope > section"));
      var counter = document.getElementById("counter");
      var progress = document.getElementById("progress");
      var notesPanel = document.getElementById("notes-panel");
      var index = 0;
      var showNotes = false;
      function layout() {
        var scale = Math.min(window.innerWidth / ${width}, window.innerHeight / ${height});
        container.style.transform = "scale(" + scale + ")";
      }
      function render() {
        if (!sections.length) {
          counter.textContent = "0 / 0";
          progress.style.width = "0%";
          notesPanel.hidden = true;
          return;
        }
        if (index < 0) index = 0;
        if (index >= sections.length) index = sections.length - 1;
        sections.forEach(function (sec, i) {
          sec.classList.toggle("active", i === index);
        });
        counter.textContent = (index + 1) + " / " + sections.length;
        progress.style.width = (((index + 1) / sections.length) * 100) + "%";
        var notesEl = sections[index].querySelector("aside.notes");
        notesPanel.textContent = notesEl ? notesEl.textContent : "No speaker notes for this slide.";
        notesPanel.hidden = !showNotes;
      }
      document.getElementById("prev").addEventListener("click", function () { index--; render(); });
      document.getElementById("next").addEventListener("click", function () { index++; render(); });
      document.getElementById("notes-toggle").addEventListener("click", function () { showNotes = !showNotes; render(); });
      window.addEventListener("keydown", function (e) {
        if (e.key === "ArrowRight" || e.key === "PageDown" || e.key === " ") { e.preventDefault(); index++; render(); }
        else if (e.key === "ArrowLeft" || e.key === "PageUp") { e.preventDefault(); index--; render(); }
        else if (e.key === "Home") { e.preventDefault(); index = 0; render(); }
        else if (e.key === "End") { e.preventDefault(); index = sections.length - 1; render(); }
        else if (e.key === "s" || e.key === "S") { showNotes = !showNotes; render(); }
      });
      window.addEventListener("resize", layout);
      layout();
      render();
    })();
  </script>
</body>
</html>
`;
}
