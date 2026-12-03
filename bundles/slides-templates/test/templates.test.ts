import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createDefaultHostModules,
  discoverMountedTemplates,
  flattenDeckSlides,
  loadSlideTemplateFromSource,
  parseSlideDeck,
  parseSlideTemplate,
  renderDeckSections,
  renderSlideToHtml,
  validateSlideData,
} from "@ipab/slides-spec";
import type {
  LoadedSlideTemplate,
  SlideRenderMeta,
  SlideTemplateComponent,
} from "@ipab/slides-spec";
import { describe, expect, test } from "vitest";
import { parse as parseYaml } from "yaml";
import {
  BulletsSlide,
  CoverSlide,
  MetricsSlide,
  QuoteSlide,
  STARTER_TEMPLATE_IDS,
  TwoColumnSlide,
} from "../src/index.js";

const pkgRoot = fileURLToPath(new URL("../", import.meta.url));
const host = createDefaultHostModules();

function makeMeta(templateId: string, slideIndex = 0): SlideRenderMeta {
  return {
    slideId: `slide-${templateId}`,
    slideIndex,
    slideCount: 5,
    deckTitle: "Test Deck",
    templateId,
  };
}

async function listRelativeFiles(
  rootDir: string,
  prefix = "",
): Promise<string[]> {
  const entries = await readdir(rootDir, { withFileTypes: true });
  const results: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    const full = path.join(rootDir, entry.name);
    if (entry.isDirectory()) {
      results.push(...(await listRelativeFiles(full, rel)));
    } else if (entry.isFile()) {
      results.push(rel);
    }
  }
  return results;
}

describe("Starter template React components", { tags: ["unit"] }, () => {
  test("CoverSlide renders full and minimal variants", () => {
    const fullHtml = renderSlideToHtml(
      CoverSlide as SlideTemplateComponent,
      {
        data: {
          eyebrow: "Keynote",
          title: "IPAB HTML Slides",
          subtitle: "Portable presentations",
          meta: ["Team", "2026"],
        },
        resolveAsset: (p) => p,
        meta: makeMeta("cover", 0),
      },
      host,
    );
    expect(fullHtml).toContain("ipab-tpl-cover");
    expect(fullHtml).toContain("Keynote");
    expect(fullHtml).toContain("IPAB HTML Slides");
    expect(fullHtml).toContain("Portable presentations");
    expect(fullHtml).toContain("Team");
    expect(fullHtml).toContain("01 / 05");

    const minimalHtml = renderSlideToHtml(
      CoverSlide as SlideTemplateComponent,
      {
        data: { title: "Minimal Cover" },
        resolveAsset: (p) => p,
        meta: makeMeta("cover", 1),
      },
      host,
    );
    expect(minimalHtml).toContain("Minimal Cover");
    expect(minimalHtml).toContain("Test Deck");
    expect(minimalHtml).not.toContain("ipab-tpl-cover__eyebrow");
    expect(minimalHtml).not.toContain("ipab-tpl-cover__subtitle");
  });

  test("BulletsSlide renders full and minimal variants", () => {
    const fullHtml = renderSlideToHtml(
      BulletsSlide as SlideTemplateComponent,
      {
        data: {
          heading: "Core Pillars",
          lead: "Three design goals",
          items: [
            { title: "Open", detail: "Standard YAML + UnixFS" },
            { title: "Fast" },
          ],
          footnote: "Source: IPAB Spec",
        },
        resolveAsset: (p) => p,
        meta: makeMeta("bullets", 1),
      },
      host,
    );
    expect(fullHtml).toContain("Core Pillars");
    expect(fullHtml).toContain("Three design goals");
    expect(fullHtml).toContain("Standard YAML + UnixFS");
    expect(fullHtml).toContain("Source: IPAB Spec");

    const minimalHtml = renderSlideToHtml(
      BulletsSlide as SlideTemplateComponent,
      {
        data: {
          heading: "Quick Points",
          items: [{ title: "Only Title" }],
        },
        resolveAsset: (p) => p,
        meta: makeMeta("bullets", 2),
      },
      host,
    );
    expect(minimalHtml).toContain("Only Title");
    expect(minimalHtml).not.toContain("ipab-tpl-bullets__lead");
    expect(minimalHtml).not.toContain("ipab-tpl-bullets__footnote");
  });

  test("TwoColumnSlide renders comparison and visual asset variants using resolveAsset", () => {
    const assetHtml = renderSlideToHtml(
      TwoColumnSlide as SlideTemplateComponent,
      {
        data: {
          heading: "Architecture",
          left: {
            title: "Bundle",
            body: "Everything travels together.",
            points: ["deck.yaml", "templates/*"],
          },
          right: {
            title: "Diagram",
            body: "Rendered live.",
            points: ["Reveal.js"],
            image: {
              src: "assets/architecture.svg",
              alt: "Architecture diagram",
              caption: "Self-contained flow",
            },
          },
        },
        resolveAsset: (p) => `/bundle/${p}`,
        meta: makeMeta("two-column", 2),
      },
      host,
    );
    expect(assetHtml).toContain('src="/bundle/assets/architecture.svg"');
    expect(assetHtml).toContain('alt="Architecture diagram"');
    expect(assetHtml).toContain("Self-contained flow");
    expect(assetHtml).toContain("deck.yaml");
    expect(assetHtml).toContain("Reveal.js");

    const minimalHtml = renderSlideToHtml(
      TwoColumnSlide as SlideTemplateComponent,
      {
        data: {
          heading: "Minimal Split",
          left: { title: "Left Only" },
          right: {
            image: {
              src: "assets/photo.png",
              alt: "Sample photo",
            },
          },
        },
        resolveAsset: (p) => p,
        meta: makeMeta("two-column", 3),
      },
      host,
    );
    expect(minimalHtml).toContain("Left Only");
    expect(minimalHtml).toContain('src="assets/photo.png"');
    expect(minimalHtml).not.toContain("ipab-tpl-two-column__caption");
    expect(minimalHtml).not.toContain("ipab-tpl-two-column__points");

    const noImageHtml = renderSlideToHtml(
      TwoColumnSlide as SlideTemplateComponent,
      {
        data: {
          heading: "Text Split",
          left: { title: "Before", points: [] },
          right: { title: "After", points: [] },
        },
        resolveAsset: (p) => p,
        meta: makeMeta("two-column", 3),
      },
      host,
    );
    expect(noImageHtml).toContain("Before");
    expect(noImageHtml).toContain("After");
    expect(noImageHtml).not.toContain("<img");
  });

  test("MetricsSlide renders full and minimal variants", () => {
    const fullHtml = renderSlideToHtml(
      MetricsSlide as SlideTemplateComponent,
      {
        data: {
          heading: "Benchmarks",
          subtitle: "Measured on Node 22",
          metrics: [
            {
              label: "Templates",
              value: "5",
              delta: "+100%",
              note: "Ready to compose",
            },
          ],
        },
        resolveAsset: (p) => p,
        meta: makeMeta("metrics", 3),
      },
      host,
    );
    expect(fullHtml).toContain("Benchmarks");
    expect(fullHtml).toContain("Measured on Node 22");
    expect(fullHtml).toContain("+100%");
    expect(fullHtml).toContain("Ready to compose");

    const minimalHtml = renderSlideToHtml(
      MetricsSlide as SlideTemplateComponent,
      {
        data: {
          heading: "Simple Metrics",
          metrics: [{ label: "Count", value: "42" }],
        },
        resolveAsset: (p) => p,
        meta: makeMeta("metrics", 3),
      },
      host,
    );
    expect(minimalHtml).toContain("42");
    expect(minimalHtml).not.toContain("ipab-tpl-metrics__subtitle");
    expect(minimalHtml).not.toContain("ipab-tpl-metrics__delta");
    expect(minimalHtml).not.toContain("ipab-tpl-metrics__note");
  });

  test("QuoteSlide renders full and minimal variants", () => {
    const fullHtml = renderSlideToHtml(
      QuoteSlide as SlideTemplateComponent,
      {
        data: {
          context: "Thesis",
          quote: "Open formats endure.",
          attribution: "IPAB",
          role: "Working Group",
        },
        resolveAsset: (p) => p,
        meta: makeMeta("quote", 4),
      },
      host,
    );
    expect(fullHtml).toContain("Thesis");
    expect(fullHtml).toContain("Open formats endure.");
    expect(fullHtml).toContain("IPAB");
    expect(fullHtml).toContain("Working Group");

    const minimalHtml = renderSlideToHtml(
      QuoteSlide as SlideTemplateComponent,
      {
        data: {
          quote: "Keep it portable.",
          attribution: "Author",
        },
        resolveAsset: (p) => p,
        meta: makeMeta("quote", 4),
      },
      host,
    );
    expect(minimalHtml).toContain("Test Deck");
    expect(minimalHtml).toContain("Keep it portable.");
    expect(minimalHtml).not.toContain("ipab-tpl-quote__role");
  });
});

describe("Template manifests & built Bundles", { tags: ["unit"] }, () => {
  test("all 5 source template.yaml manifests parse and reject invalid payloads", async () => {
    expect(STARTER_TEMPLATE_IDS).toEqual([
      "cover",
      "bullets",
      "two-column",
      "metrics",
      "quote",
    ]);

    for (const id of STARTER_TEMPLATE_IDS) {
      const yamlPath = path.join(
        pkgRoot,
        "src",
        "templates",
        id,
        "template.yaml",
      );
      const raw = await readFile(yamlPath, "utf8");
      const manifest = parseSlideTemplate(raw);
      expect(manifest.id).toBe(id);
      expect(manifest.runtime.react).toBe("^19");
      expect(manifest.implementation.entry).toBe("impl/index.mjs");
      expect(manifest.implementation.styles).toEqual(["impl/style.css"]);

      expect(() => {
        validateSlideData(manifest, { unexpectedProperty: true });
      }).toThrow();
    }
  });

  test("all 5 built template bundles and CARs load via host-injected factory without React bundled", async () => {
    for (const id of STARTER_TEMPLATE_IDS) {
      const bundleDir = path.join(pkgRoot, "dist", "templates", id);
      const carPath = path.join(pkgRoot, "dist", "templates", `${id}.car`);

      const carStat = await stat(carPath);
      expect(carStat.size).toBeGreaterThan(0);

      const bundleMeta = parseYaml(
        await readFile(path.join(bundleDir, ".bundle.yaml"), "utf8"),
      ) as Record<string, unknown>;
      expect(bundleMeta["entry"]).toBe("template.yaml");
      expect(bundleMeta["type"]).toBe(".bundle-type.yaml");

      const manifest = parseSlideTemplate(
        await readFile(path.join(bundleDir, "template.yaml"), "utf8"),
      );
      const implSource = await readFile(
        path.join(bundleDir, manifest.implementation.entry),
        "utf8",
      );
      expect(implSource).toContain(
        "export default function createSlideTemplate(host)",
      );
      expect(implSource).not.toContain("react.production");

      const css = await readFile(
        path.join(bundleDir, "impl", "style.css"),
        "utf8",
      );
      expect(css).toContain("--slide-bg");
      expect(css).toContain("--slide-fg");

      const component = await loadSlideTemplateFromSource(implSource, host);
      const html = renderSlideToHtml(
        component,
        {
          data: manifest.example,
          resolveAsset: (p) => p,
          meta: makeMeta(id, 0),
        },
        host,
      );
      expect(html).toContain(`ipab-tpl-${id}`);
    }
  });

  test("assembled self-contained example-deck bundle and CAR render all 5 slides", async () => {
    const deckDir = path.join(pkgRoot, "dist", "example-deck");
    const deckCarPath = path.join(pkgRoot, "dist", "example-deck.car");

    const carStat = await stat(deckCarPath);
    expect(carStat.size).toBeGreaterThan(0);

    const files = await listRelativeFiles(deckDir);
    expect(files).toContain(".bundle.yaml");
    expect(files).toContain(".bundle-type.yaml");
    expect(files).toContain("deck.yaml");
    expect(files).toContain("assets/architecture.svg");

    const mounted = discoverMountedTemplates(files);
    expect([...mounted].sort()).toEqual([...STARTER_TEMPLATE_IDS].sort());

    const deck = parseSlideDeck(
      await readFile(path.join(deckDir, "deck.yaml"), "utf8"),
    );
    expect(deck.version).toBe(2);
    expect(deck.title).toBe("IPAB HTML Slides");
    expect(deck.plan).toBeTruthy();
    expect(deck.sections.length).toBeGreaterThanOrEqual(2);
    expect(deck.sections.some((section) => Boolean(section.plan))).toBe(true);
    const flattened = flattenDeckSlides(deck);
    expect(flattened).toHaveLength(5);
    expect(flattened.some(({ slide }) => Boolean(slide.plan))).toBe(true);
    for (const { slide } of flattened) {
      expect(slide.notes).toBeTruthy();
    }

    const loadedTemplates = new Map<string, LoadedSlideTemplate>();
    for (const alias of mounted) {
      const tplDir = path.join(deckDir, "templates", alias);
      const manifest = parseSlideTemplate(
        await readFile(path.join(tplDir, "template.yaml"), "utf8"),
      );
      const implSource = await readFile(
        path.join(tplDir, manifest.implementation.entry),
        "utf8",
      );
      const component = await loadSlideTemplateFromSource(implSource, host);
      const styles: string[] = [];
      for (const styleRel of manifest.implementation.styles ?? []) {
        styles.push(await readFile(path.join(tplDir, styleRel), "utf8"));
      }
      loadedTemplates.set(alias, { manifest, component, styles });
    }

    const rendered = renderDeckSections({
      deck,
      templates: loadedTemplates,
      host,
      resolveAsset: (assetPath) => `/deck/${assetPath}`,
    });

    expect(rendered.slides).toHaveLength(5);
    expect(rendered.templateStyles).toHaveLength(5);
    expect(rendered.themeCss).toContain("--slide-primary: #1d4ed8;");
    expect(rendered.sectionsHtml).toContain(
      'src="/deck/assets/architecture.svg"',
    );
    expect(rendered.sectionsHtml).toContain('data-section-id="opening"');
    expect(rendered.sectionsHtml).toContain(
      'data-section-title="Opening &amp; Motivation"',
    );
    expect(rendered.sectionsHtml).toContain('<aside class="notes">');
    expect(rendered.sectionsHtml).not.toContain(deck.plan!);
  });
});
