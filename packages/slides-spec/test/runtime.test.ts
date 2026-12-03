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

const DECK_PLAN_SENTINEL = "DECK_PLAN_SENTINEL_DO_NOT_RENDER";
const SECTION_PLAN_SENTINEL = "SECTION_PLAN_SENTINEL_DO_NOT_RENDER";
const SLIDE_PLAN_SENTINEL = "SLIDE_PLAN_SENTINEL_DO_NOT_RENDER";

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

  test("renderDeckSections renders sections linearly with escaped attributes, section meta, and strict plan isolation", async () => {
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
          return host.React.createElement(
            "h1",
            {
              "data-meta-section-id": meta.sectionId ?? "",
              "data-meta-section-title": meta.sectionTitle ?? "",
              "data-meta-section-index": meta.sectionIndex === undefined ? "" : String(meta.sectionIndex),
              "data-meta-section-count": meta.sectionCount === undefined ? "" : String(meta.sectionCount),
              "data-meta-slide-in-sec": meta.slideIndexInSection === undefined ? "" : String(meta.slideIndexInSection),
              "data-meta-sec-slide-count": meta.sectionSlideCount === undefined ? "" : String(meta.sectionSlideCount),
            },
            data.heading + " (" + (meta.slideIndex + 1) + "/" + meta.slideCount + ")"
          );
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
      plan: DECK_PLAN_SENTINEL,
      theme: { primary: "#123456" },
      sections: [
        {
          id: "sec-1",
          title: "Intro & <Overview>",
          plan: SECTION_PLAN_SENTINEL,
          slides: [
            {
              id: "slide-1",
              template: "hero",
              notes: `Check <script> & "quotes" 'single'`,
              plan: SLIDE_PLAN_SENTINEL,
              data: { heading: "First" },
            },
            {
              id: "slide-2",
              template: "hero",
              plan: `Second slide plan: ${SLIDE_PLAN_SENTINEL}`,
              data: { heading: "Second" },
            },
          ],
        },
        {
          id: "sec-empty",
          title: "Planned",
          plan: `Empty section plan: ${SECTION_PLAN_SENTINEL}`,
          slides: [],
        },
        {
          id: "sec-2",
          title: 'Wrap "Up"',
          slides: [
            {
              id: "slide-3",
              template: "hero",
              data: { heading: "Third" },
            },
          ],
        },
      ],
    };

    const rendered = renderDeckSections({ deck, templates, host });
    expect(rendered.slides).toHaveLength(3);
    expect(rendered.templateStyles).toHaveLength(1);
    expect(rendered.templateStyles[0]?.templateId).toBe("hero");
    expect(rendered.themeCss).toContain("--slide-primary: #123456;");

    // Linear <section> output without nested sections or synthetic divider slides
    expect(rendered.sectionsHtml).not.toContain("<section><section");
    expect(rendered.sectionsHtml).not.toContain('data-section-id="sec-empty"');
    expect(rendered.sectionsHtml).toContain('data-slide-id="slide-1"');
    expect(rendered.sectionsHtml).toContain('data-template="hero"');
    expect(rendered.sectionsHtml).toContain('data-section-id="sec-1"');
    expect(rendered.sectionsHtml).toContain(
      'data-section-title="Intro &amp; &lt;Overview&gt;"',
    );
    expect(rendered.sectionsHtml).toContain('data-section-id="sec-2"');
    expect(rendered.sectionsHtml).toContain(
      'data-section-title="Wrap &quot;Up&quot;"',
    );

    // SlideRenderMeta 6 section fields populated
    expect(rendered.slides[0]?.sectionId).toBe("sec-1");
    expect(rendered.slides[0]?.sectionTitle).toBe("Intro & <Overview>");
    expect(rendered.slides[0]?.html).toContain(
      'data-meta-section-index="0" data-meta-section-count="3" data-meta-slide-in-sec="0" data-meta-sec-slide-count="2"',
    );
    expect(rendered.slides[2]?.sectionId).toBe("sec-2");
    expect(rendered.slides[2]?.sectionTitle).toBe('Wrap "Up"');
    expect(rendered.slides[2]?.html).toContain(
      'data-meta-section-index="2" data-meta-section-count="3" data-meta-slide-in-sec="0" data-meta-sec-slide-count="1"',
    );

    // Notes escaped and plan strictly isolated
    expect(rendered.sectionsHtml).toContain(
      '<aside class="notes">Check &lt;script&gt; &amp; &quot;quotes&quot; &#39;single&#39;</aside>',
    );
    expect(rendered.slides[0]?.notes).toBe(
      `Check <script> & "quotes" 'single'`,
    );
    expect(rendered.slides[1]?.notes).toBeUndefined();
    expect(
      "plan" in (rendered.slides[0] as unknown as Record<string, unknown>),
    ).toBe(false);

    const renderedJson = JSON.stringify(rendered);
    expect(rendered.sectionsHtml).not.toContain(DECK_PLAN_SENTINEL);
    expect(rendered.sectionsHtml).not.toContain(SECTION_PLAN_SENTINEL);
    expect(rendered.sectionsHtml).not.toContain(SLIDE_PLAN_SENTINEL);
    expect(renderedJson).not.toContain(DECK_PLAN_SENTINEL);
    expect(renderedJson).not.toContain(SECTION_PLAN_SENTINEL);
    expect(renderedJson).not.toContain(SLIDE_PLAN_SENTINEL);

    // Single-template renderSlideToHtml remains compatible when section meta fields are omitted
    const singleHtml = renderSlideToHtml(
      component,
      {
        data: { heading: "Standalone" },
        resolveAsset: (p) => p,
        meta: {
          slideId: "solo",
          slideIndex: 0,
          slideCount: 1,
          deckTitle: "Solo",
          templateId: "hero",
        },
      },
      host,
    );
    expect(singleHtml).toContain("Standalone (1/1)");
    expect(singleHtml).toContain('data-meta-section-id=""');

    // 0-slide outline decks render safely
    const zeroSectionsRendered = renderDeckSections({
      deck: {
        version: SLIDE_DECK_PROTOCOL_VERSION,
        title: "Empty",
        theme: { primary: "#123456" },
        sections: [],
      },
      templates,
      host,
    });
    expect(zeroSectionsRendered.sectionsHtml).toBe("");
    expect(zeroSectionsRendered.slides).toEqual([]);
    expect(zeroSectionsRendered.templateStyles).toEqual([]);
    expect(zeroSectionsRendered.themeCss).toContain(
      "--slide-primary: #123456;",
    );

    const emptySectionsRendered = renderDeckSections({
      deck: {
        version: SLIDE_DECK_PROTOCOL_VERSION,
        title: "Outline Only",
        plan: DECK_PLAN_SENTINEL,
        theme: { primary: "#123456" },
        sections: [
          {
            id: "s1",
            title: "Draft 1",
            plan: SECTION_PLAN_SENTINEL,
            slides: [],
          },
          { id: "s2", title: "Draft 2", slides: [] },
        ],
      },
      templates,
      host,
    });
    expect(emptySectionsRendered.sectionsHtml).toBe("");
    expect(emptySectionsRendered.slides).toEqual([]);
    expect(emptySectionsRendered.templateStyles).toEqual([]);
    expect(emptySectionsRendered.themeCss).toContain(
      "--slide-primary: #123456;",
    );

    // Template with empty styles produces no templateStyles entry
    const noStyleTemplates = new Map<string, LoadedSlideTemplate>([
      ["hero", { manifest, component, styles: ["   "] }],
    ]);
    const noStyleRendered = renderDeckSections({
      deck: {
        ...deck,
        sections: [
          {
            id: "sec-plain",
            title: "Plain",
            slides: [
              { id: "s1", template: "hero", data: { heading: "Plain" } },
            ],
          },
        ],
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
          sections: [
            {
              id: "sec-bad",
              title: "Bad",
              slides: [{ id: "s1", template: "missing", data: {} }],
            },
          ],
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
          sections: [
            {
              id: "sec-bad",
              title: "Bad",
              slides: [{ id: "s1", template: "hero", data: { heading: "" } }],
            },
          ],
        },
        templates,
        host,
      }),
    ).toThrow(/Invalid slide data/);
  });
});
