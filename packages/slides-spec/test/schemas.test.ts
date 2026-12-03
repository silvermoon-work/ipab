import { describe, expect, test } from "vitest";
import {
  SLIDE_DECK_PROTOCOL_VERSION,
  SLIDE_TEMPLATE_PROTOCOL_VERSION,
  discoverMountedTemplates,
  flattenDeckSlides,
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

const DECK_PLAN_SENTINEL = "DECK_PLAN_SENTINEL_DO_NOT_RENDER";
const SECTION_PLAN_SENTINEL = "SECTION_PLAN_SENTINEL_DO_NOT_RENDER";
const SLIDE_PLAN_SENTINEL = "SLIDE_PLAN_SENTINEL_DO_NOT_RENDER";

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
    plan: `Overall narrative: ${DECK_PLAN_SENTINEL}`,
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
    sections: [
      {
        id: "sec-intro",
        title: "Introduction",
        description: "Context and framing",
        plan: `Opening plan: ${SECTION_PLAN_SENTINEL}`,
        slides: [
          {
            id: "cover",
            template: "title-hero",
            notes: "Welcome everyone to the review.",
            plan: `Cover plan: ${SLIDE_PLAN_SENTINEL}`,
            data: { heading: "Q4 Review" },
          },
          {
            id: "summary-1",
            template: "title-hero",
            data: { heading: "Highlights", subtitle: "Key wins" },
          },
        ],
      },
      {
        id: "sec-wrap",
        title: "Wrap-up",
        slides: [
          {
            id: "closing",
            template: "title-hero",
            data: { heading: "Next Steps" },
          },
        ],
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

  test("parseSlideDeck accepts version 2 object, YAML string, and Uint8Array with sections and plan", () => {
    expect(SLIDE_DECK_PROTOCOL_VERSION).toBe(2);
    expect(SLIDE_TEMPLATE_PROTOCOL_VERSION).toBe(1);

    const deck = validDeck();
    expect(parseSlideDeck(deck)).toEqual(deck);

    const yamlText = stringifySlideDeck(deck);
    expect(parseSlideDeck(yamlText)).toEqual(deck);

    const bytes = new TextEncoder().encode(yamlText);
    expect(parseSlideDeck(bytes)).toEqual(deck);
  });

  test("parseSlideDeck accepts empty outline states (0 sections, single empty section, multiple empty sections)", () => {
    const emptyDeck = parseSlideDeck({
      version: SLIDE_DECK_PROTOCOL_VERSION,
      title: "Empty",
      sections: [],
    });
    expect(emptyDeck.sections).toHaveLength(0);
    expect(flattenDeckSlides(emptyDeck)).toHaveLength(0);

    const singleEmptySection = parseSlideDeck({
      version: SLIDE_DECK_PROTOCOL_VERSION,
      title: "One Empty",
      plan: "Draft outline",
      sections: [{ id: "s1", title: "Opening", slides: [] }],
    });
    expect(singleEmptySection.sections).toHaveLength(1);
    expect(flattenDeckSlides(singleEmptySection)).toHaveLength(0);

    const multiEmptySections = parseSlideDeck({
      version: SLIDE_DECK_PROTOCOL_VERSION,
      title: "Two Empty",
      sections: [
        { id: "s1", title: "Opening", plan: "Set context", slides: [] },
        { id: "s2", title: "Roadmap", description: "Later", slides: [] },
      ],
    });
    expect(multiEmptySections.sections).toHaveLength(2);
    expect(flattenDeckSlides(multiEmptySections)).toHaveLength(0);
  });

  test("parseSlideDeck rejects legacy version 1 and top-level slides", () => {
    const deck = validDeck();

    expect(() => parseSlideDeck({ ...deck, version: 1 })).toThrow(
      /Invalid slide deck document/,
    );
    expect(() =>
      parseSlideDeck({
        version: SLIDE_DECK_PROTOCOL_VERSION,
        title: "Legacy",
        slides: [],
      }),
    ).toThrow(/Invalid slide deck document/);
    expect(() =>
      parseSlideDeck({
        ...deck,
        slides: [],
      }),
    ).toThrow(/Invalid slide deck document/);
  });

  test("parseSlideDeck enforces strict schema validation across deck, section, and slide levels", () => {
    const deck = validDeck();

    expect(() => parseSlideDeck({ ...deck, extra: true })).toThrow(
      /Invalid slide deck document/,
    );
    expect(() =>
      parseSlideDeck({
        ...deck,
        sections: [{ id: "s1", title: "S1", slides: [], extra: 1 }],
      }),
    ).toThrow(/Invalid slide deck document/);
    expect(() =>
      parseSlideDeck({
        ...deck,
        sections: [
          {
            id: "s1",
            title: "S1",
            slides: [{ id: "a", template: "title-hero", data: {}, extra: "x" }],
          },
        ],
      }),
    ).toThrow(/Invalid slide deck document/);
    expect(() =>
      parseSlideDeck({
        ...deck,
        sections: [{ id: "Bad Section", title: "S1", slides: [] }],
      }),
    ).toThrow(/Invalid slide deck document/);
    expect(() =>
      parseSlideDeck({
        ...deck,
        sections: [{ id: "s1", title: "", slides: [] }],
      }),
    ).toThrow(/Invalid slide deck document/);
    expect(() =>
      parseSlideDeck({
        ...deck,
        sections: [
          {
            id: "s1",
            title: "S1",
            slides: [{ id: "bad/id", template: "title-hero", data: {} }],
          },
        ],
      }),
    ).toThrow(/Invalid slide deck document/);
    expect(() =>
      parseSlideDeck({
        ...deck,
        sections: [
          {
            id: "s1",
            title: "S1",
            slides: [{ id: "s1", template: "Bad_Tpl", data: {} }],
          },
        ],
      }),
    ).toThrow(/Invalid slide deck document/);
    expect(() =>
      parseSlideDeck({
        ...deck,
        reveal: { transition: "warp" },
      }),
    ).toThrow(/Invalid slide deck document/);
  });

  test("parseSlideDeck rejects duplicate section IDs and duplicate slide IDs within or across sections", () => {
    const deck = validDeck();

    expect(() =>
      parseSlideDeck({
        ...deck,
        sections: [
          { id: "dup-sec", title: "A", slides: [] },
          { id: "dup-sec", title: "B", slides: [] },
        ],
      }),
    ).toThrow('Invalid slide deck document: duplicate section id "dup-sec"');

    expect(() =>
      parseSlideDeck({
        ...deck,
        sections: [
          {
            id: "sec-1",
            title: "A",
            slides: [
              { id: "dup-slide", template: "title-hero", data: {} },
              { id: "dup-slide", template: "title-hero", data: {} },
            ],
          },
        ],
      }),
    ).toThrow('Invalid slide deck document: duplicate slide id "dup-slide"');

    expect(() =>
      parseSlideDeck({
        ...deck,
        sections: [
          {
            id: "sec-a",
            title: "A",
            slides: [{ id: "cross-dup", template: "title-hero", data: {} }],
          },
          {
            id: "sec-b",
            title: "B",
            slides: [{ id: "cross-dup", template: "title-hero", data: {} }],
          },
        ],
      }),
    ).toThrow('Invalid slide deck document: duplicate slide id "cross-dup"');
  });

  test("stringifySlideDeck round-trips empty sections and multiline plan fields losslessly", () => {
    const deck: SlideDeckDocument = {
      version: SLIDE_DECK_PROTOCOL_VERSION,
      title: "Roundtrip Deck",
      plan: "Line 1\n- Bullet A\n- Bullet B",
      sections: [
        {
          id: "sec-empty",
          title: "Planned Opening",
          plan: "Step 1\nStep 2",
          slides: [],
        },
        {
          id: "sec-body",
          title: "Main Body",
          description: "Core content",
          slides: [
            {
              id: "slide-1",
              template: "title-hero",
              notes: "Speaker line 1\nSpeaker line 2",
              plan: "Refine metrics\nAdd diagram",
              data: { heading: "Architecture" },
            },
          ],
        },
      ],
    };

    const yaml = stringifySlideDeck(deck);
    const roundTripped = parseSlideDeck(yaml);
    expect(roundTripped).toEqual(deck);
  });
});

describe("flattenDeckSlides", { tags: ["unit"] }, () => {
  test("computes linear and per-section indices across non-empty and empty sections", () => {
    const deck: SlideDeckDocument = {
      version: SLIDE_DECK_PROTOCOL_VERSION,
      title: "Flatten Test",
      sections: [
        {
          id: "sec-0",
          title: "Intro",
          slides: [
            { id: "s0", template: "title-hero", data: {} },
            { id: "s1", template: "title-hero", data: {} },
          ],
        },
        {
          id: "sec-empty",
          title: "Placeholder",
          slides: [],
        },
        {
          id: "sec-2",
          title: "Closing",
          slides: [{ id: "s2", template: "title-hero", data: {} }],
        },
      ],
    };

    const flattened = flattenDeckSlides(deck);
    expect(flattened).toHaveLength(3);
    expect(flattened[0]).toMatchObject({
      slideIndex: 0,
      slideCount: 3,
      sectionIndex: 0,
      sectionCount: 3,
      slideIndexInSection: 0,
      sectionSlideCount: 2,
    });
    expect(flattened[0]?.slide.id).toBe("s0");
    expect(flattened[0]?.section.id).toBe("sec-0");

    expect(flattened[1]).toMatchObject({
      slideIndex: 1,
      slideCount: 3,
      sectionIndex: 0,
      sectionCount: 3,
      slideIndexInSection: 1,
      sectionSlideCount: 2,
    });
    expect(flattened[1]?.slide.id).toBe("s1");

    expect(flattened[2]).toMatchObject({
      slideIndex: 2,
      slideCount: 3,
      sectionIndex: 2,
      sectionCount: 3,
      slideIndexInSection: 0,
      sectionSlideCount: 1,
    });
    expect(flattened[2]?.slide.id).toBe("s2");
    expect(flattened[2]?.section.id).toBe("sec-2");

    expect(
      flattenDeckSlides({
        version: SLIDE_DECK_PROTOCOL_VERSION,
        title: "Zero Sections",
        sections: [],
      }),
    ).toEqual([]);
    expect(
      flattenDeckSlides({
        version: SLIDE_DECK_PROTOCOL_VERSION,
        title: "All Empty",
        sections: [
          { id: "e1", title: "E1", slides: [] },
          { id: "e2", title: "E2", slides: [] },
        ],
      }),
    ).toEqual([]);
  });
});
