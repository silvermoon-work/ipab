import { describe, expect, test } from "vitest";
import {
  DARK_THEME_TOKENS,
  DEFAULT_THEME_TOKENS,
  SLIDE_DECK_PROTOCOL_VERSION,
  SLIDE_TEMPLATE_PROTOCOL_VERSION,
  buildThemeCss,
  createDefaultHostModules,
  loadSlideTemplateFromSource,
  renderDeckSections,
  renderSlideToHtml,
} from "../src/index.js";
import type {
  LoadedSlideTemplate,
  SlideDeckDocument,
  SlideTemplateManifest,
} from "../src/index.js";

describe("theme CSS generation", { tags: ["unit"] }, () => {
  test("buildThemeCss uses DEFAULT_THEME_TOKENS and merges overrides", () => {
    const defaultCss = buildThemeCss();
    expect(defaultCss).toContain(`--slide-bg: ${DEFAULT_THEME_TOKENS.bg};`);
    expect(defaultCss).toContain(
      `--slide-font-heading: ${DEFAULT_THEME_TOKENS.fontHeading};`,
    );

    const darkCss = buildThemeCss(DARK_THEME_TOKENS);
    expect(darkCss).toContain(`--slide-bg: ${DARK_THEME_TOKENS.bg};`);
    expect(darkCss).toContain(`--slide-primary: ${DARK_THEME_TOKENS.primary};`);

    const partialCss = buildThemeCss({ primary: "#ff0055" });
    expect(partialCss).toContain("--slide-primary: #ff0055;");
    expect(partialCss).toContain(`--slide-bg: ${DEFAULT_THEME_TOKENS.bg};`);
  });

  test("buildThemeCss rejects CSS/HTML injection attempts", () => {
    expect(() => buildThemeCss({ bg: "#fff; color: red" })).toThrow(
      /Unsafe CSS value/,
    );
    expect(() => buildThemeCss({ fg: "} body { display: none" })).toThrow(
      /Unsafe CSS value/,
    );
    expect(() =>
      buildThemeCss({ accent: "</style><script>alert(1)</script>" }),
    ).toThrow(/Unsafe CSS value/);
    expect(() => buildThemeCss({ surface: "   " })).toThrow(/Unsafe CSS value/);
    expect(() => buildThemeCss({ border: "#ccc\ncolor: red" })).toThrow(
      /Unsafe CSS value/,
    );
  });
});

describe("slide template loading and rendering", { tags: ["unit"] }, () => {
  test("loadSlideTemplateFromSource loads ESM factory and renders HTML", async () => {
    const host = createDefaultHostModules({
      "custom-helper": { prefix: "Hello" },
    });

    const source = `
      export default function createTemplate(host) {
        const React = host.React;
        const helper = host.modules["custom-helper"];
        return function DemoSlide({ data, resolveAsset, meta }) {
          return React.createElement(
            "article",
            { "data-index": String(meta.slideIndex) },
            React.createElement("h1", null, helper.prefix + ", " + data.title),
            React.createElement("img", { src: resolveAsset("./assets/pic.png"), alt: "pic" })
          );
        };
      }
    `;

    const component = await loadSlideTemplateFromSource(source, host);
    const html = renderSlideToHtml(
      component,
      {
        data: { title: "World" },
        resolveAsset: (p) => `/bundle/${p.replace(/^\.\//, "")}`,
        meta: {
          slideId: "s1",
          slideIndex: 0,
          slideCount: 1,
          deckTitle: "Demo",
          templateId: "demo",
        },
      },
      host,
    );

    expect(html).toContain("<h1>Hello, World</h1>");
    expect(html).toContain('src="/bundle/assets/pic.png"');
    expect(html).toContain('data-index="0"');
  });

  test("loadSlideTemplateFromSource rejects non-function default export or non-component return", async () => {
    const host = createDefaultHostModules();

    await expect(
      loadSlideTemplateFromSource("export default 42;", host),
    ).rejects.toThrow(/must default-export a factory function/);

    await expect(
      loadSlideTemplateFromSource(
        "export default () => 'not-a-component';",
        host,
      ),
    ).rejects.toThrow(/must return a React component function/);
  });

  test("renderDeckSections renders sections, escapes notes, deduplicates template styles, and validates data", async () => {
    const host = createDefaultHostModules();
    const manifest: SlideTemplateManifest = {
      version: SLIDE_TEMPLATE_PROTOCOL_VERSION,
      id: "hero",
      title: "Hero",
      description: "Hero slide",
      whenToUse: "Opening slide",
      runtime: { react: "^19.0.0" },
      implementation: { entry: "impl/index.mjs", styles: ["impl/style.css"] },
      schema: {
        type: "object",
        required: ["heading"],
        properties: { heading: { type: "string", minLength: 1 } },
      },
      example: { heading: "Example" },
    };

    const component = await loadSlideTemplateFromSource(
      `export default function (host) {
        return function Hero({ data, meta }) {
          return host.React.createElement("h1", null, data.heading + " (" + (meta.slideIndex + 1) + "/" + meta.slideCount + ")");
        };
      }`,
      host,
    );

    const templates = new Map<string, LoadedSlideTemplate>([
      [
        "hero",
        {
          manifest,
          component,
          styles: [".hero { color: var(--slide-primary); }"],
        },
      ],
    ]);

    const deck: SlideDeckDocument = {
      version: SLIDE_DECK_PROTOCOL_VERSION,
      title: "My Deck",
      theme: { primary: "#123456" },
      slides: [
        {
          id: "slide-1",
          template: "hero",
          notes: `Check <script> & "quotes" 'single'`,
          data: { heading: "First" },
        },
        {
          id: "slide-2",
          template: "hero",
          data: { heading: "Second" },
        },
      ],
    };

    const rendered = renderDeckSections({ deck, templates, host });
    expect(rendered.slides).toHaveLength(2);
    expect(rendered.templateStyles).toHaveLength(1);
    expect(rendered.templateStyles[0]?.templateId).toBe("hero");
    expect(rendered.themeCss).toContain("--slide-primary: #123456;");
    expect(rendered.sectionsHtml).toContain('data-slide-id="slide-1"');
    expect(rendered.sectionsHtml).toContain("<h1>First (1/2)</h1>");
    expect(rendered.sectionsHtml).toContain("<h1>Second (2/2)</h1>");
    expect(rendered.sectionsHtml).toContain(
      '<aside class="notes">Check &lt;script&gt; &amp; &quot;quotes&quot; &#39;single&#39;</aside>',
    );
    expect(rendered.slides[0]?.notes).toBe(
      `Check <script> & "quotes" 'single'`,
    );
    expect(rendered.slides[1]?.notes).toBeUndefined();

    // Template with empty styles produces no templateStyles entry
    const noStyleTemplates = new Map<string, LoadedSlideTemplate>([
      ["hero", { manifest, component, styles: ["   "] }],
    ]);
    const noStyleRendered = renderDeckSections({
      deck: {
        ...deck,
        slides: [{ id: "s1", template: "hero", data: { heading: "Plain" } }],
      },
      templates: noStyleTemplates,
      host,
    });
    expect(noStyleRendered.templateStyles).toEqual([]);

    // Missing template throws
    expect(() =>
      renderDeckSections({
        deck: {
          ...deck,
          slides: [{ id: "s1", template: "missing", data: {} }],
        },
        templates,
        host,
      }),
    ).toThrow(/references missing template "missing"/);

    // Invalid slide data throws
    expect(() =>
      renderDeckSections({
        deck: {
          ...deck,
          slides: [{ id: "s1", template: "hero", data: { heading: "" } }],
        },
        templates,
        host,
      }),
    ).toThrow(/Invalid slide data/);
  });
});
