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
  createMemoryBundle,
  createMemoryStorage,
  createSampleDeck,
  createSampleFiles,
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
    expect(rendered.sectionsHtml).toContain("Quarterly Architecture Review");
    expect(rendered.sectionsHtml).toContain("assets/logo.svg");
    expect(rendered.templateStyles).toHaveLength(1);
    expect(rendered.themeCss).toContain("--slide-primary: #38bdf8");

    const updatedMeta = slideDeckDocumentSchema.parse(
      await session.invoke("updateDeckMeta", {
        title: "Updated Architecture Review",
        description: null,
        theme: { primary: "#22c55e" },
        reveal: { transition: "slide", controls: false },
      }),
    );
    expect(updatedMeta.title).toBe("Updated Architecture Review");
    expect(updatedMeta.description).toBeUndefined();
    expect(updatedMeta.theme).toEqual({ primary: "#22c55e" });
    expect(updatedMeta.reveal).toEqual({
      transition: "slide",
      controls: false,
    });

    // Clear theme and reveal via null
    const clearedMeta = slideDeckDocumentSchema.parse(
      await session.invoke("updateDeckMeta", {
        theme: null,
        reveal: null,
        description: "Restored description",
      }),
    );
    expect(clearedMeta.theme).toBeUndefined();
    expect(clearedMeta.reveal).toBeUndefined();
    expect(clearedMeta.description).toBe("Restored description");

    // Upsert new slide at index 1
    const afterInsert = slideDeckDocumentSchema.parse(
      await session.invoke("upsertSlide", {
        id: "highlights",
        template: "bullet-list",
        notes: "Mention key wins.",
        index: 1,
        data: { heading: "Highlights", items: ["Fast builds", "Zero CDN"] },
      }),
    );
    expect(afterInsert.slides.map((s) => s.id)).toEqual([
      "cover",
      "highlights",
      "agenda",
    ]);

    // Update existing slide in place
    const afterUpdate = slideDeckDocumentSchema.parse(
      await session.invoke("upsertSlide", {
        id: "highlights",
        template: "bullet-list",
        data: { heading: "Key Highlights", items: ["Updated point"] },
      }),
    );
    expect(afterUpdate.slides[1]?.data).toEqual({
      heading: "Key Highlights",
      items: ["Updated point"],
    });

    // Move existing slide via index
    const afterMove = slideDeckDocumentSchema.parse(
      await session.invoke("upsertSlide", {
        id: "highlights",
        template: "bullet-list",
        index: 2,
        data: { heading: "Key Highlights", items: ["Moved point"] },
      }),
    );
    expect(afterMove.slides.map((s) => s.id)).toEqual([
      "cover",
      "agenda",
      "highlights",
    ]);

    // Append new slide without index
    const afterAppend = slideDeckDocumentSchema.parse(
      await session.invoke("upsertSlide", {
        id: "closing",
        template: "title-hero",
        data: { headline: "Thank you" },
      }),
    );
    expect(afterAppend.slides.map((s) => s.id)).toEqual([
      "cover",
      "agenda",
      "highlights",
      "closing",
    ]);

    // Reorder slides
    const afterReorder = slideDeckDocumentSchema.parse(
      await session.invoke("reorderSlides", {
        ids: ["closing", "cover", "highlights", "agenda"],
      }),
    );
    expect(afterReorder.slides.map((s) => s.id)).toEqual([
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
    expect(afterDelete.slides.map((s) => s.id)).toEqual([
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
    expect(savedDeck.slides.map((s) => s.id)).toEqual([
      "closing",
      "cover",
      "agenda",
    ]);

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
        template: "non-existent",
        data: {},
      }),
    ).rejects.toThrow(/not mounted/i);

    await expect(
      session.invoke("upsertSlide", {
        id: "bad-data",
        template: "title-hero",
        data: { subtitle: "Missing required headline" },
      }),
    ).rejects.toThrow();

    await expect(
      session.invoke("deleteSlide", { id: "missing-slide" }),
    ).rejects.toThrow(/not found/i);

    await expect(
      session.invoke("reorderSlides", { ids: ["cover"] }),
    ).rejects.toThrow(/exact permutation/i);

    await expect(
      session.invoke("reorderSlides", { ids: ["cover", "cover"] }),
    ).rejects.toThrow(/Duplicate slide id/i);

    await expect(
      session.invoke("reorderSlides", { ids: ["cover", "unknown"] }),
    ).rejects.toThrow(/Unknown slide id/i);

    const read = readDeckOutputSchema.parse(
      await session.invoke("readDeck", {}),
    );
    expect(read.deck.slides.map((s) => s.id)).toEqual(["cover", "agenda"]);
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
      slides: [{ id: "s1", template: "missing-tpl", data: {} }],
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
