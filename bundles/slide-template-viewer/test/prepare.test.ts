import { describe, expect, test, vi } from "vitest";
import type { SlideTemplateManifest } from "@ipab/slides-spec";
import {
  prepareTemplate,
  prepareTemplateRuntime,
} from "../src/server/prepare.js";

const SAMPLE_ENTRY = `export default function createTemplate({ React }) {
  return function TitleSlide({ data, meta }) {
    if (data.heading === "THROW_ERROR") {
      throw new Error("Template render exploded");
    }
    return React.createElement(
      "div",
      { className: "title-slide", "data-slide-id": meta.slideId },
      React.createElement("h1", null, data.heading),
      data.subtitle ? React.createElement("p", null, data.subtitle) : null,
    );
  };
}`;

const SAMPLE_CSS = `.title-slide h1 { color: var(--slide-primary); }`;

function makeManifest(
  overrides: Partial<SlideTemplateManifest> = {},
): SlideTemplateManifest {
  return {
    version: 1,
    id: "title-hero",
    title: "Title Hero",
    description: "Centered opening slide with heading and optional subtitle.",
    whenToUse: "Use for the first slide of a deck or major section breaks.",
    runtime: {
      react: "^19.0.0",
      modules: ["react"],
    },
    implementation: {
      entry: "template.mjs",
      styles: ["style.css"],
    },
    schema: {
      type: "object",
      additionalProperties: false,
      required: ["heading"],
      properties: {
        heading: { type: "string", minLength: 1 },
        subtitle: { type: "string" },
      },
    },
    example: {
      heading: "Open HTML Slides",
      subtitle: "Portable decks on IPAB",
    },
    ...overrides,
  };
}

function makeStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function makeContext(files: Record<string, Uint8Array | string>) {
  const encoder = new TextEncoder();
  return {
    signal: new AbortController().signal,
    readFile: vi.fn((path: string) => {
      const value = files[path];
      if (value === undefined) {
        return Promise.reject(new Error(`Missing file: ${path}`));
      }
      const bytes = typeof value === "string" ? encoder.encode(value) : value;
      return Promise.resolve(makeStream(bytes));
    }),
  };
}

describe("slide-template server preparation", { tags: ["unit"] }, () => {
  test("parses manifest, reads entry and styles, and pre-renders example HTML", async () => {
    const manifest = makeManifest();
    const context = makeContext({
      "template.mjs": SAMPLE_ENTRY,
      "style.css": SAMPLE_CSS,
    });

    const result = await prepareTemplate(manifest, context);

    expect(result.manifest).toEqual(manifest);
    expect(result.entrySource).toBe(SAMPLE_ENTRY);
    expect(result.templateCss).toBe(SAMPLE_CSS);
    expect(result.exampleHtml).toContain("Open HTML Slides");
    expect(result.exampleHtml).toContain("Portable decks on IPAB");
    expect(result.exampleHtml).toContain('data-slide-id="example"');
    expect(result.lightThemeCss).toContain("--slide-bg:");
    expect(result.darkThemeCss).toContain("--slide-bg: #0f172a");
    expect(result.formattedSchema).toBe(
      JSON.stringify(manifest.schema, null, 2),
    );
    expect(result.formattedExample).toBe(
      JSON.stringify(manifest.example, null, 2),
    );
    expect(context.readFile.mock.calls).toEqual([
      ["template.mjs"],
      ["style.css"],
    ]);
  });

  test("prepareTemplateRuntime dynamically renders valid payloads and reports validation/render errors", async () => {
    const manifest = makeManifest();
    const context = makeContext({
      "template.mjs": SAMPLE_ENTRY,
      "style.css": SAMPLE_CSS,
    });

    const runtime = await prepareTemplateRuntime(manifest, context);

    const rendered = runtime.renderPayload({
      heading: "Dynamic Heading",
      subtitle: "Live preview",
    });
    expect(rendered.ok).toBe(true);
    if (rendered.ok) {
      expect(rendered.html).toContain("Dynamic Heading");
      expect(rendered.html).toContain("Live preview");
      expect(rendered.html).toContain('data-slide-id="preview"');
    }

    const invalid = runtime.renderPayload({ subtitle: "Missing heading" });
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.errors[0]).toContain("Invalid slide data");
    }

    const exploded = runtime.renderPayload({ heading: "THROW_ERROR" });
    expect(exploded).toEqual({
      ok: false,
      errors: ["Template render exploded"],
    });
  });

  test("handles templates without optional styles", async () => {
    const manifest = makeManifest({
      implementation: { entry: "template.mjs" },
    });
    const context = makeContext({ "template.mjs": SAMPLE_ENTRY });

    const result = await prepareTemplate(manifest, context);

    expect(result.templateCss).toBe("");
    expect(result.exampleHtml).toContain("Open HTML Slides");
    expect(context.readFile.mock.calls).toEqual([["template.mjs"]]);
  });

  test("rejects invalid manifest before reading any files", async () => {
    const context = makeContext({ "template.mjs": SAMPLE_ENTRY });
    await expect(
      prepareTemplate({ version: 1, id: "BAD ID" }, context),
    ).rejects.toThrow();
    expect(context.readFile).not.toHaveBeenCalled();
  });

  test("rejects missing files, invalid UTF-8, and oversized entry or style files", async () => {
    const manifest = makeManifest();

    await expect(prepareTemplate(manifest, makeContext({}))).rejects.toThrow(
      "Missing file: template.mjs",
    );

    await expect(
      prepareTemplate(
        manifest,
        makeContext({
          "template.mjs": new Uint8Array([0xff]),
          "style.css": SAMPLE_CSS,
        }),
      ),
    ).rejects.toThrow();

    await expect(
      prepareTemplate(
        manifest,
        makeContext({
          "template.mjs": new Uint8Array(2 * 1024 * 1024 + 1),
          "style.css": SAMPLE_CSS,
        }),
      ),
    ).rejects.toThrow("2048 KiB limit");

    await expect(
      prepareTemplate(
        manifest,
        makeContext({
          "template.mjs": SAMPLE_ENTRY,
          "style.css": new Uint8Array(512 * 1024 + 1),
        }),
      ),
    ).rejects.toThrow("512 KiB limit");
  });

  test("honors cancellation before reading template files", async () => {
    const controller = new AbortController();
    controller.abort(new Error("Cancelled"));
    const context = {
      ...makeContext({ "template.mjs": SAMPLE_ENTRY }),
      signal: controller.signal,
    };

    await expect(prepareTemplate(makeManifest(), context)).rejects.toThrow(
      "Cancelled",
    );
    expect(context.readFile).not.toHaveBeenCalled();
  });
});
