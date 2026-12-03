import { describe, expect, test } from "vitest";
import {
  SLIDE_DECK_PROTOCOL_VERSION,
  SLIDE_TEMPLATE_PROTOCOL_VERSION,
  discoverMountedTemplates,
  isSafeRelativePath,
  normalizeAssetPath,
  parseSlideDeck,
  parseSlideTemplate,
  slideDeckType,
  slideTemplateType,
  stringifySlideDeck,
  stringifySlideTemplate,
  validateSlideData,
} from "../src/index.js";
import type { SlideDeckDocument, SlideTemplateManifest } from "../src/index.js";

function validTemplate(): SlideTemplateManifest {
  return {
    version: SLIDE_TEMPLATE_PROTOCOL_VERSION,
    id: "title-hero",
    title: "Title Hero",
    description: "Opening slide with title and subtitle",
    whenToUse: "Use for the cover slide of a presentation.",
    runtime: {
      react: "^19.0.0",
      modules: ["lucide-react"],
    },
    implementation: {
      entry: "impl/index.mjs",
      styles: ["impl/style.css"],
    },
    schema: {
      type: "object",
      required: ["heading"],
      additionalProperties: false,
      properties: {
        heading: { type: "string", minLength: 1 },
        subtitle: { type: "string" },
      },
    },
    example: {
      heading: "Welcome",
      subtitle: "Open HTML Slides",
    },
  };
}

function validDeck(): SlideDeckDocument {
  return {
    version: SLIDE_DECK_PROTOCOL_VERSION,
    title: "Quarterly Review",
    description: "Q4 engineering review",
    theme: {
      primary: "#1d4ed8",
      accent: "#0f766e",
    },
    reveal: {
      transition: "fade",
      controls: true,
      progress: true,
      slideNumber: true,
      center: false,
      width: 1280,
      height: 720,
    },
    slides: [
      {
        id: "cover",
        template: "title-hero",
        notes: "Welcome everyone to the review.",
        data: { heading: "Q4 Review" },
      },
      {
        id: "summary-1",
        template: "title-hero",
        data: { heading: "Highlights", subtitle: "Key wins" },
      },
    ],
  };
}

describe("paths and mounted template discovery", { tags: ["unit"] }, () => {
  test("isSafeRelativePath accepts clean relative paths and rejects unsafe paths", () => {
    expect(isSafeRelativePath("impl/index.mjs")).toBe(true);
    expect(isSafeRelativePath("assets/img/logo.png")).toBe(true);

    expect(isSafeRelativePath("")).toBe(false);
    expect(isSafeRelativePath("/etc/passwd")).toBe(false);
    expect(isSafeRelativePath("../secret.txt")).toBe(false);
    expect(isSafeRelativePath("impl/../secret.txt")).toBe(false);
    expect(isSafeRelativePath("impl/./index.mjs")).toBe(false);
    expect(isSafeRelativePath("impl\\index.mjs")).toBe(false);
    expect(isSafeRelativePath("impl//index.mjs")).toBe(false);
    expect(isSafeRelativePath("impl/a?b=1")).toBe(false);
    expect(isSafeRelativePath("impl/a#hash")).toBe(false);
    expect(isSafeRelativePath("impl/a:b")).toBe(false);
    expect(isSafeRelativePath("impl/a\u0000b")).toBe(false);
    expect(isSafeRelativePath("a".repeat(1025))).toBe(false);
  });

  test("normalizeAssetPath strips leading ./ and rejects traversal", () => {
    expect(normalizeAssetPath("assets/logo.png")).toBe("assets/logo.png");
    expect(normalizeAssetPath("./assets/logo.png")).toBe("assets/logo.png");
    expect(normalizeAssetPath("././assets/logo.png")).toBe("assets/logo.png");
    expect(() => normalizeAssetPath("../escape.png")).toThrow(
      /Unsafe asset path/,
    );
    expect(() => normalizeAssetPath("/abs/logo.png")).toThrow(
      /Unsafe asset path/,
    );
  });

  test("discoverMountedTemplates returns sorted unique template aliases", () => {
    const files = [
      ".bundle.yaml",
      "deck.yaml",
      "templates/zebra/template.yaml",
      "templates/zebra/impl/index.mjs",
      "templates/alpha-1/template.yaml",
      "templates/alpha-1/template.yaml",
      "templates/INVALID_UPPER/template.yaml",
      "templates/nested/extra/template.yaml",
      "assets/photo.png",
    ];
    expect(discoverMountedTemplates(files)).toEqual(["alpha-1", "zebra"]);
  });
});

describe("slide template and deck schemas", { tags: ["unit"] }, () => {
  test("bundle type definitions declare YAML contentType and schemas", () => {
    expect(slideTemplateType.contentType).toBe("application/yaml");
    expect(slideTemplateType.schema).toBeDefined();
    expect(slideDeckType.contentType).toBe("application/yaml");
    expect(slideDeckType.schema).toBeDefined();
  });

  test("parseSlideTemplate accepts object, YAML string, and Uint8Array", () => {
    const tpl = validTemplate();
    expect(parseSlideTemplate(tpl)).toEqual(tpl);

    const yamlText = stringifySlideTemplate(tpl);
    expect(parseSlideTemplate(yamlText)).toEqual(tpl);

    const bytes = new TextEncoder().encode(yamlText);
    expect(parseSlideTemplate(bytes)).toEqual(tpl);
  });

  test("parseSlideTemplate rejects invalid manifests, unsafe paths, and bad examples", () => {
    const base = validTemplate();

    expect(() => parseSlideTemplate({ ...base, version: 2 })).toThrow(
      /Invalid slide template manifest/,
    );

    expect(() => parseSlideTemplate({ ...base, id: "Bad_ID" })).toThrow(
      /Invalid slide template manifest/,
    );

    expect(() =>
      parseSlideTemplate({
        ...base,
        implementation: { entry: "../escape.mjs" },
      }),
    ).toThrow(/unsafe implementation\.entry/);

    expect(() =>
      parseSlideTemplate({
        ...base,
        implementation: { entry: "impl/index.mjs", styles: ["/abs.css"] },
      }),
    ).toThrow(/unsafe implementation\.styles/);

    expect(() =>
      parseSlideTemplate({
        ...base,
        example: { wrong: 123 },
      }),
    ).toThrow(/example failed schema validation/);
  });

  test("validateSlideData validates data against template schema and caches validator", () => {
    const tpl = validTemplate();
    expect(() => {
      validateSlideData(tpl, { heading: "Hello" });
    }).not.toThrow();
    // Second call hits WeakMap cache
    expect(() => {
      validateSlideData(tpl, { heading: "Again", subtitle: "Sub" });
    }).not.toThrow();

    expect(() => {
      validateSlideData(tpl, { heading: "" });
    }).toThrow(/Invalid slide data for template "title-hero"/);

    const brokenSchemaTpl: SlideTemplateManifest = {
      ...tpl,
      schema: { type: "not-a-valid-type" },
    };
    expect(() => {
      validateSlideData(brokenSchemaTpl, {});
    }).toThrow(/Invalid JSON Schema in slide template "title-hero"/);
  });

  test("parseSlideDeck accepts object, YAML string, and Uint8Array", () => {
    const deck = validDeck();
    expect(parseSlideDeck(deck)).toEqual(deck);

    const yamlText = stringifySlideDeck(deck);
    expect(parseSlideDeck(yamlText)).toEqual(deck);

    const bytes = new TextEncoder().encode(yamlText);
    expect(parseSlideDeck(bytes)).toEqual(deck);
  });

  test("parseSlideDeck rejects invalid documents and duplicate slide IDs", () => {
    const deck = validDeck();

    expect(() => parseSlideDeck({ ...deck, version: 99 })).toThrow(
      /Invalid slide deck document/,
    );

    expect(() =>
      parseSlideDeck({
        ...deck,
        reveal: { transition: "warp" },
      }),
    ).toThrow(/Invalid slide deck document/);

    expect(() =>
      parseSlideDeck({
        ...deck,
        slides: [
          { id: "dup", template: "title-hero", data: { heading: "A" } },
          { id: "dup", template: "title-hero", data: { heading: "B" } },
        ],
      }),
    ).toThrow(/duplicate slide id "dup"/);
  });
});
