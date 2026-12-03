import { createOpenSession } from "@ipab/open-sdk";
import { parseSlideDeck } from "@ipab/slides-spec";
import { describe, expect, it } from "vitest";
import YAML from "yaml";
import { slideDeckFormat, slidesApp, supportedTypes } from "../src/app.js";
import {
  listTemplatesOutputSchema,
  MAX_TEXT_FILE_BYTES,
  mimeTypeForPath,
  readBoundedBytes,
  readDeckOutputSchema,
  renderDeckOutputSchema,
  slideDeckDocumentSchema,
  slidesModel,
} from "../src/model.js";
import {
  bytesStream,
  createEmptySectionsDeck,
  createMemoryBundle,
  createMemoryStorage,
  createSampleDeck,
  createSampleFiles,
  DECK_PLAN_SENTINEL,
  SECTION_PLAN_SENTINEL,
  SLIDE_PLAN_SENTINEL,
} from "./fixtures.js";

describe("slideDeckFormat and shared actions", { tags: ["unit"] }, () => {
  it("declares slideDeckType automatically via supportedTypes", async () => {
    const types = await supportedTypes(slidesApp);
    expect(types).toHaveLength(1);
    expect(types[0]?.type.contentType).toBe("application/yaml");
  });

  it("loads deck + mounted templates and saves updated deck.yaml while preserving other files", async () => {
    const { storage, bundleCid, savedFiles } = createMemoryStorage();
    const session = await createOpenSession({
      app: slidesApp,
      bundleCid,
      storage,
    });

    const read = readDeckOutputSchema.parse(
      await session.invoke("readDeck", {}),
    );
    expect(read.deck.title).toBe("Quarterly Architecture Review");
    expect(read.templates.map((t) => t.alias)).toEqual([
      "bullet-list",
      "title-hero",
    ]);

    const templates = listTemplatesOutputSchema.parse(
      await session.invoke("listTemplates", {}),
    );
    expect(templates.templates).toHaveLength(2);
    expect(templates.templates[1]?.whenToUse).toContain("cover slide");

    const rendered = renderDeckOutputSchema.parse(
      await session.invoke("renderDeck", { revision: 3 }),
    );
    expect(rendered.title).toBe("Quarterly Architecture Review");
    expect(rendered.revision).toBe(3);
    expect(rendered.slides).toHaveLength(2);
    expect(rendered.slides[0]?.sectionId).toBe("sec-intro");
    expect(rendered.slides[0]?.sectionTitle).toBe("Introduction");
    expect(rendered.sectionsHtml).toContain("Quarterly Architecture Review");
    expect(rendered.sectionsHtml).toContain("assets/logo.svg");
    expect(rendered.sectionsHtml).not.toContain(DECK_PLAN_SENTINEL);
    expect(rendered.sectionsHtml).not.toContain(SECTION_PLAN_SENTINEL);
    expect(rendered.sectionsHtml).not.toContain(SLIDE_PLAN_SENTINEL);
    expect(rendered.templateStyles).toHaveLength(1);
    expect(rendered.themeCss).toContain("--slide-primary: #38bdf8");

    const updatedMeta = slideDeckDocumentSchema.parse(
      await session.invoke("updateDeckMeta", {
        title: "Updated Architecture Review",
        description: null,
        plan: "Updated deck plan",
        theme: { primary: "#22c55e" },
        reveal: { transition: "slide", controls: false },
      }),
    );
    expect(updatedMeta.title).toBe("Updated Architecture Review");
    expect(updatedMeta.description).toBeUndefined();
    expect(updatedMeta.plan).toBe("Updated deck plan");
    expect(updatedMeta.theme).toEqual({ primary: "#22c55e" });
    expect(updatedMeta.reveal).toEqual({
      transition: "slide",
      controls: false,
    });

    // Clear plan, theme, and reveal via null; omit description to preserve
    const clearedMeta = slideDeckDocumentSchema.parse(
      await session.invoke("updateDeckMeta", {
        plan: null,
        theme: null,
        reveal: null,
        description: "Restored description",
      }),
    );
    expect(clearedMeta.plan).toBeUndefined();
    expect(clearedMeta.theme).toBeUndefined();
    expect(clearedMeta.reveal).toBeUndefined();
    expect(clearedMeta.description).toBe("Restored description");

    // Upsert new slide at index 1 inside sec-intro
    const afterInsert = slideDeckDocumentSchema.parse(
      await session.invoke("upsertSlide", {
        id: "highlights",
        sectionId: "sec-intro",
        template: "bullet-list",
        notes: "Mention key wins.",
        plan: "Cover top 2 wins",
        index: 1,
        data: { heading: "Highlights", items: ["Fast builds", "Zero CDN"] },
      }),
    );
    expect(afterInsert.sections[0]?.slides.map((s) => s.id)).toEqual([
      "cover",
      "highlights",
      "agenda",
    ]);

    // Update existing slide in place: omitting notes & plan preserves existing values
    const afterUpdate = slideDeckDocumentSchema.parse(
      await session.invoke("upsertSlide", {
        id: "highlights",
        template: "bullet-list",
        data: { heading: "Key Highlights", items: ["Updated point"] },
      }),
    );
    expect(afterUpdate.sections[0]?.slides[1]?.data).toEqual({
      heading: "Key Highlights",
      items: ["Updated point"],
    });
    expect(afterUpdate.sections[0]?.slides[1]?.notes).toBe("Mention key wins.");
    expect(afterUpdate.sections[0]?.slides[1]?.plan).toBe("Cover top 2 wins");

    // Move existing slide within same section via index and clear notes via null
    const afterMove = slideDeckDocumentSchema.parse(
      await session.invoke("upsertSlide", {
        id: "highlights",
        template: "bullet-list",
        notes: null,
        plan: "Updated slide plan",
        index: 2,
        data: { heading: "Key Highlights", items: ["Moved point"] },
      }),
    );
    expect(afterMove.sections[0]?.slides.map((s) => s.id)).toEqual([
      "cover",
      "agenda",
      "highlights",
    ]);
    expect(afterMove.sections[0]?.slides[2]?.notes).toBeUndefined();
    expect(afterMove.sections[0]?.slides[2]?.plan).toBe("Updated slide plan");

    // Move existing slide across sections (sec-intro -> sec-deep-dive)
    const afterCrossMove = slideDeckDocumentSchema.parse(
      await session.invoke("upsertSlide", {
        id: "highlights",
        sectionId: "sec-deep-dive",
        template: "bullet-list",
        data: { heading: "Deep Highlights", items: ["Cross-section"] },
      }),
    );
    expect(afterCrossMove.sections[0]?.slides.map((s) => s.id)).toEqual([
      "cover",
      "agenda",
    ]);
    expect(afterCrossMove.sections[1]?.slides.map((s) => s.id)).toEqual([
      "highlights",
    ]);

    // Move slide back to sec-intro at index 0
    const afterMoveBack = slideDeckDocumentSchema.parse(
      await session.invoke("upsertSlide", {
        id: "highlights",
        sectionId: "sec-intro",
        index: 0,
        template: "bullet-list",
        data: { heading: "Back in Intro", items: ["Front"] },
      }),
    );
    expect(afterMoveBack.sections[0]?.slides.map((s) => s.id)).toEqual([
      "highlights",
      "cover",
      "agenda",
    ]);

    // Append new slide without index
    const afterAppend = slideDeckDocumentSchema.parse(
      await session.invoke("upsertSlide", {
        id: "closing",
        sectionId: "sec-intro",
        template: "title-hero",
        data: { headline: "Thank you" },
      }),
    );
    expect(afterAppend.sections[0]?.slides.map((s) => s.id)).toEqual([
      "highlights",
      "cover",
      "agenda",
      "closing",
    ]);

    // Reorder slides within sec-intro
    const afterReorder = slideDeckDocumentSchema.parse(
      await session.invoke("reorderSlides", {
        sectionId: "sec-intro",
        ids: ["closing", "cover", "highlights", "agenda"],
      }),
    );
    expect(afterReorder.sections[0]?.slides.map((s) => s.id)).toEqual([
      "closing",
      "cover",
      "highlights",
      "agenda",
    ]);

    // Delete slide
    const afterDelete = slideDeckDocumentSchema.parse(
      await session.invoke("deleteSlide", {
        id: "highlights",
      }),
    );
    expect(afterDelete.sections[0]?.slides.map((s) => s.id)).toEqual([
      "closing",
      "cover",
      "agenda",
    ]);

    // Save checkpoint and verify persisted deck.yaml + untouched templates/assets
    const saved = await session.checkpoint();
    const persisted = savedFiles.get(saved.bundleCid)!;
    expect(persisted["templates/title-hero/index.mjs"]).toBeDefined();
    expect(persisted["assets/logo.svg"]).toBeDefined();
    const savedDeck = parseSlideDeck(
      YAML.parse(new TextDecoder().decode(persisted["deck.yaml"])) as unknown,
    );
    expect(savedDeck.title).toBe("Updated Architecture Review");
    expect(savedDeck.sections[0]?.slides.map((s) => s.id)).toEqual([
      "closing",
      "cover",
      "agenda",
    ]);

    await session.close();
  });

  it("supports section lifecycle, progressive outline workflow, and force delete rules", async () => {
    const { storage, bundleCid, savedFiles } = createMemoryStorage(
      createSampleFiles(createEmptySectionsDeck()),
    );
    const session = await createOpenSession({
      app: slidesApp,
      bundleCid,
      storage,
    });

    // Progressive workflow: deck plan -> empty sections -> slides -> reorder -> persist
    await session.invoke("updateDeckMeta", {
      plan: "Progressive planning arc",
    });

    const s1 = slideDeckDocumentSchema.parse(
      await session.invoke("upsertSection", {
        id: "sec-closing",
        title: "Closing",
        description: "Wrap up",
        plan: "Summarize key takeaways",
      }),
    );
    expect(s1.sections.map((s) => s.id)).toEqual(["sec-closing"]);
    expect(s1.sections[0]?.slides).toEqual([]);

    const s2 = slideDeckDocumentSchema.parse(
      await session.invoke("upsertSection", {
        id: "sec-preface",
        title: "Preface",
        index: 0,
      }),
    );
    expect(s2.sections.map((s) => s.id)).toEqual([
      "sec-preface",
      "sec-closing",
    ]);
    expect(s2.sections[0]?.description).toBeUndefined();
    expect(s2.sections[0]?.plan).toBeUndefined();

    const s3 = slideDeckDocumentSchema.parse(
      await session.invoke("upsertSection", {
        id: "sec-appendix",
        title: "Appendix",
        index: 999,
      }),
    );
    expect(s3.sections.map((s) => s.id)).toEqual([
      "sec-preface",
      "sec-closing",
      "sec-appendix",
    ]);

    // Add slide to sec-closing then update sec-closing metadata without losing slides
    await session.invoke("upsertSlide", {
      id: "final-slide",
      sectionId: "sec-closing",
      template: "title-hero",
      plan: "Final punchline",
      data: { headline: "Done" },
    });

    const updatedSec = slideDeckDocumentSchema.parse(
      await session.invoke("upsertSection", {
        id: "sec-closing",
        title: "Closing Remarks",
      }),
    );
    expect(updatedSec.sections[1]?.slides.map((s) => s.id)).toEqual([
      "final-slide",
    ]);
    expect(updatedSec.sections[1]?.description).toBe("Wrap up");
    expect(updatedSec.sections[1]?.plan).toBe("Summarize key takeaways");

    // Clear description/plan via null and move section index
    const movedSec = slideDeckDocumentSchema.parse(
      await session.invoke("upsertSection", {
        id: "sec-closing",
        title: "Closing Remarks",
        description: null,
        plan: null,
        index: 0,
      }),
    );
    expect(movedSec.sections.map((s) => s.id)).toEqual([
      "sec-closing",
      "sec-preface",
      "sec-appendix",
    ]);
    expect(movedSec.sections[0]?.description).toBeUndefined();
    expect(movedSec.sections[0]?.plan).toBeUndefined();

    // Reorder sections
    const reorderedSec = slideDeckDocumentSchema.parse(
      await session.invoke("reorderSections", {
        ids: ["sec-preface", "sec-closing", "sec-appendix"],
      }),
    );
    expect(reorderedSec.sections.map((s) => s.id)).toEqual([
      "sec-preface",
      "sec-closing",
      "sec-appendix",
    ]);

    // Delete empty section succeeds
    const afterEmptyDel = slideDeckDocumentSchema.parse(
      await session.invoke("deleteSection", { id: "sec-appendix" }),
    );
    expect(afterEmptyDel.sections.map((s) => s.id)).toEqual([
      "sec-preface",
      "sec-closing",
    ]);

    // Delete non-empty section refused without force: true
    await expect(
      session.invoke("deleteSection", { id: "sec-closing" }),
    ).rejects.toThrow(/is not empty \(1 slides\); pass force: true/);

    await expect(
      session.invoke("deleteSection", { id: "sec-closing", force: false }),
    ).rejects.toThrow(/is not empty/);

    // Force delete succeeds
    const afterForceDel = slideDeckDocumentSchema.parse(
      await session.invoke("deleteSection", {
        id: "sec-closing",
        force: true,
      }),
    );
    expect(afterForceDel.sections.map((s) => s.id)).toEqual(["sec-preface"]);

    // Persist and reload
    const saved = await session.checkpoint();
    const persisted = parseSlideDeck(
      YAML.parse(
        new TextDecoder().decode(savedFiles.get(saved.bundleCid)!["deck.yaml"]),
      ) as unknown,
    );
    expect(persisted.plan).toBe("Progressive planning arc");
    expect(persisted.sections.map((s) => s.id)).toEqual(["sec-preface"]);

    await session.close();
  });

  it("rejects invalid mutations without corrupting the model", async () => {
    const { storage, bundleCid } = createMemoryStorage();
    const session = await createOpenSession({
      app: slidesApp,
      bundleCid,
      storage,
    });

    await expect(
      session.invoke("upsertSlide", {
        id: "bad-tpl",
        sectionId: "sec-intro",
        template: "non-existent",
        data: {},
      }),
    ).rejects.toThrow(/not mounted/i);

    await expect(
      session.invoke("upsertSlide", {
        id: "bad-data",
        sectionId: "sec-intro",
        template: "title-hero",
        data: { subtitle: "Missing required headline" },
      }),
    ).rejects.toThrow();

    await expect(
      session.invoke("upsertSlide", {
        id: "missing-sec-id",
        template: "title-hero",
        data: { headline: "No section" },
      }),
    ).rejects.toThrow(/sectionId is required/i);

    await expect(
      session.invoke("upsertSlide", {
        id: "ghost-sec-slide",
        sectionId: "ghost",
        template: "title-hero",
        data: { headline: "Ghost" },
      }),
    ).rejects.toThrow(/Section "ghost" not found/);

    await expect(
      session.invoke("upsertSlide", {
        id: "cover",
        sectionId: "ghost",
        template: "title-hero",
        data: { headline: "Ghost" },
      }),
    ).rejects.toThrow(/Section "ghost" not found/);

    await expect(
      session.invoke("deleteSlide", { id: "missing-slide" }),
    ).rejects.toThrow(/not found/i);

    await expect(
      session.invoke("deleteSection", { id: "missing-sec" }),
    ).rejects.toThrow(/Section "missing-sec" not found/);

    await expect(
      session.invoke("reorderSections", { ids: ["sec-intro"] }),
    ).rejects.toThrow(/exact permutation/i);

    await expect(
      session.invoke("reorderSections", { ids: ["sec-intro", "sec-intro"] }),
    ).rejects.toThrow(/Duplicate section id/i);

    await expect(
      session.invoke("reorderSections", { ids: ["sec-intro", "unknown"] }),
    ).rejects.toThrow(/Unknown section id/i);

    await expect(
      session.invoke("reorderSlides", {
        sectionId: "missing-sec",
        ids: ["cover"],
      }),
    ).rejects.toThrow(/Section "missing-sec" not found/);

    await expect(
      session.invoke("reorderSlides", {
        sectionId: "sec-intro",
        ids: ["cover"],
      }),
    ).rejects.toThrow(/exact permutation/i);

    await expect(
      session.invoke("reorderSlides", {
        sectionId: "sec-intro",
        ids: ["cover", "cover"],
      }),
    ).rejects.toThrow(/Duplicate slide id/i);

    await expect(
      session.invoke("reorderSlides", {
        sectionId: "sec-intro",
        ids: ["cover", "unknown"],
      }),
    ).rejects.toThrow(/Unknown slide id/i);

    const read = readDeckOutputSchema.parse(
      await session.invoke("readDeck", {}),
    );
    expect(read.deck.sections[0]?.slides.map((s) => s.id)).toEqual([
      "cover",
      "agenda",
    ]);
    await session.close();
  });

  it("validates format load and save error paths", async () => {
    const files = createSampleFiles();
    const badManifest = createSampleFiles();
    badManifest["templates/title-hero/template.yaml"] =
      new TextEncoder().encode(
        `version: 1\nid: title-hero\ntitle: Hero\ndescription: d\nwhenToUse: w\nruntime:\n  react: "^19"\nimplementation:\n  entry: "../escape.mjs"\nschema:\n  type: object\nexample: {}\n`,
      );
    const badBundle = await createMemoryBundle(badManifest);
    await expect(slideDeckFormat.load(badBundle, {})).rejects.toThrow();

    // Unsafe style path
    const badStyleFiles = createSampleFiles();
    badStyleFiles["templates/title-hero/template.yaml"] =
      new TextEncoder().encode(
        `version: 1\nid: title-hero\ntitle: Hero\ndescription: d\nwhenToUse: w\nruntime:\n  react: "^19"\nimplementation:\n  entry: index.mjs\n  styles:\n    - "../bad.css"\nschema:\n  type: object\nexample: {}\n`,
      );
    const badStyleBundle = await createMemoryBundle(badStyleFiles);
    await expect(slideDeckFormat.load(badStyleBundle, {})).rejects.toThrow();

    // Missing template referenced by slide
    const deck = createSampleDeck();
    const missingTplFiles = createSampleFiles({
      ...deck,
      sections: [
        {
          id: "sec-1",
          title: "Section 1",
          slides: [{ id: "s1", template: "missing-tpl", data: {} }],
        },
      ],
    });
    const missingTplBundle = await createMemoryBundle(missingTplFiles);
    await expect(slideDeckFormat.load(missingTplBundle, {})).rejects.toThrow(
      /unmounted template/i,
    );

    // Oversized deck.yaml on save
    const validBundle = await createMemoryBundle(files);
    const loaded = slidesModel.parse(
      await slideDeckFormat.load(validBundle, {}),
    );
    const hugeDeck = {
      ...loaded.deck,
      description: "x".repeat(MAX_TEXT_FILE_BYTES + 100),
    };
    await expect(
      slideDeckFormat.save!(
        { ...loaded, deck: hugeDeck },
        { bundle: validBundle },
      ),
    ).rejects.toThrow(/exceeds/i);
  });

  it("validates model parser, bounded reads, and MIME helpers", async () => {
    expect(() => slidesModel.parse(null)).toThrow(/must be an object/i);
    expect(() =>
      slidesModel.parse({ deck: createSampleDeck(), templates: [] }),
    ).toThrow(/templates must be an object/i);
    expect(() =>
      slidesModel.parse({
        deck: createSampleDeck(),
        templates: { "title-hero": null },
      }),
    ).toThrow(/Invalid mounted template/i);
    expect(() =>
      slidesModel.parse({
        deck: createSampleDeck(),
        templates: { "title-hero": { alias: "other" } },
      }),
    ).toThrow(/alias mismatch/i);
    expect(() =>
      slidesModel.parse({
        deck: createSampleDeck(),
        templates: { "title-hero": { alias: "title-hero", sourceCode: "" } },
      }),
    ).toThrow(/sourceCode must be non-empty/i);
    expect(() =>
      slidesModel.parse({
        deck: createSampleDeck(),
        templates: {
          "title-hero": {
            alias: "title-hero",
            sourceCode: "export default () => () => null;",
            styles: [123],
          },
        },
      }),
    ).toThrow(/styles must be string\[\]/i);

    await expect(
      readBoundedBytes(bytesStream(new Uint8Array(16)), 8, "Test file"),
    ).rejects.toThrow(/Test file exceeds 8 bytes/);

    const ac = new AbortController();
    ac.abort();
    await expect(
      readBoundedBytes(
        bytesStream(new Uint8Array(4)),
        100,
        "Aborted",
        ac.signal,
      ),
    ).rejects.toThrow();

    expect(mimeTypeForPath("assets/diagram.svg")).toBe("image/svg+xml");
    expect(mimeTypeForPath("assets/photo.PNG")).toBe("image/png");
    expect(mimeTypeForPath("assets/file.unknown")).toBe(
      "application/octet-stream",
    );
  });
});
