import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test, vi } from "vitest";
import { stringify as stringifyYaml } from "yaml";
import { slideDeckType, slideTemplateType } from "@ipab/slides-spec";
import type * as WebAppModule from "@ipab/web-app";
import type { RunWebAppOptions, WebAppContext } from "@ipab/web-app";

const capturedCalls: RunWebAppOptions[] = [];

vi.mock("@ipab/web-app", async (importOriginal) => {
  const actual = await importOriginal<typeof WebAppModule>();
  return {
    ...actual,
    runWebApp: vi.fn((options: RunWebAppOptions) => {
      capturedCalls.push(options);
      return Promise.resolve();
    }),
  };
});

import {
  loadSlideTemplateBundle,
  runSlideTemplateViewer,
} from "../src/server/runtime.js";

const SAMPLE_BUNDLE_YAML = stringifyYaml({
  title: "Hero Demo Template",
  type: ".bundle-type.yaml",
  entry: "template.yaml",
});

const SAMPLE_TYPE_YAML = stringifyYaml(slideTemplateType);

const SAMPLE_TEMPLATE_YAML = stringifyYaml({
  version: 1,
  id: "hero-demo",
  title: "Hero Demo",
  description: "Demo hero slide template.",
  whenToUse: "Use for opening slides.",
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
      note: { type: "string" },
    },
  },
  example: {
    heading: "Initial Title",
    note: "Initial Note",
  },
});

const SAMPLE_ENTRY_MJS = `export default function createTemplate({ React }) {
  return function HeroDemo({ data, meta }) {
    return React.createElement(
      "div",
      { className: "hero-demo", "data-slide-id": meta.slideId },
      React.createElement("h1", null, data.heading),
      data.note ? React.createElement("p", null, data.note) : null,
    );
  };
}`;

const SAMPLE_STYLE_CSS = `.hero-demo h1 { color: var(--slide-primary); }`;

const SAMPLE_INDEX_HTML = `<!doctype html>
<html>
  <body>
    <div id="ipab-viewer"><!--ipab-viewer--></div>
    <!--ipab-viewer-state-->
  </body>
</html>`;

function makeStream(text: string): ReadableStream<Uint8Array> {
  const bytes = new TextEncoder().encode(text);
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(bytes);
      controller.close();
    },
  });
}

function makeWebAppContext(
  filesByCid: Record<string, Record<string, string>>,
  appCid = "bafy-app",
): WebAppContext {
  return {
    appCid,
    readFile: vi.fn((rootCid: string, path: string) => {
      const files = filesByCid[rootCid];
      const value = files?.[path];
      if (value === undefined) {
        return Promise.reject(new Error(`Missing ${rootCid}:${path}`));
      }
      return Promise.resolve(makeStream(value));
    }),
  };
}

const tempDirs: string[] = [];

function createTempTemplateFolder(): string {
  const dir = mkdtempSync(join(process.cwd(), ".test-slide-template-"));
  tempDirs.push(dir);
  writeFileSync(join(dir, ".bundle.yaml"), SAMPLE_BUNDLE_YAML);
  writeFileSync(join(dir, ".bundle-type.yaml"), SAMPLE_TYPE_YAML);
  writeFileSync(join(dir, "template.yaml"), SAMPLE_TEMPLATE_YAML);
  writeFileSync(join(dir, "template.mjs"), SAMPLE_ENTRY_MJS);
  writeFileSync(join(dir, "style.css"), SAMPLE_STYLE_CSS);
  return dir;
}

afterEach(() => {
  capturedCalls.length = 0;
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
  vi.clearAllMocks();
});

describe("slide-template viewer runtime", { tags: ["unit"] }, () => {
  test("loads from contentCid, SSR-renders frontend, and serves renderPreview RPC", async () => {
    const context = makeWebAppContext({
      "bafy-app": {
        "resources/web/index.html": SAMPLE_INDEX_HTML,
      },
      "bafy-template": {
        ".bundle.yaml": SAMPLE_BUNDLE_YAML,
        ".bundle-type.yaml": SAMPLE_TYPE_YAML,
        "template.yaml": SAMPLE_TEMPLATE_YAML,
        "template.mjs": SAMPLE_ENTRY_MJS,
        "style.css": SAMPLE_STYLE_CSS,
      },
    });

    await runSlideTemplateViewer({
      context,
      source: "bafy-template",
      frontendRoot: "resources/web",
    });

    expect(capturedCalls).toHaveLength(1);
    const call = capturedCalls[0]!;
    expect(call.frontendRoot).toBe("resources/web");

    // Verify SSR renderFrontend injects viewer HTML and escaped JSON state
    const html = await call.renderFrontend!({
      signal: new AbortController().signal,
    });
    expect(html).toContain("Hero Demo");
    expect(html).toContain("Initial Title");
    expect(html).toContain(
      '<script id="ipab-viewer-state" type="application/json">',
    );
    expect(html).not.toContain("<!--ipab-viewer-->");
    expect(html).not.toContain("<!--ipab-viewer-state-->");

    // Verify renderPreview RPC handler with valid payload, invalid JSON, and invalid schema
    const renderPreview = call.handlers.renderPreview!;
    const rpcCall = {
      signal: new AbortController().signal,
      emit: vi.fn(),
    };

    const valid = await renderPreview.invoke(
      {
        payloadText: JSON.stringify({
          heading: "Updated Live",
          note: "From RPC",
        }),
      },
      rpcCall,
    );
    expect(valid).toEqual({
      ok: true,
      html: '<div class="hero-demo" data-slide-id="preview"><h1>Updated Live</h1><p>From RPC</p></div>',
    });

    const invalidJson = await renderPreview.invoke(
      { payloadText: "{bad-json" },
      rpcCall,
    );
    expect(invalidJson).toEqual({
      ok: false,
      errors: [expect.stringContaining("Invalid JSON:")],
    });

    const invalidSchema = await renderPreview.invoke(
      { payloadText: JSON.stringify({ note: "Missing heading" }) },
      rpcCall,
    );
    expect(invalidSchema).toEqual({
      ok: false,
      errors: [expect.stringContaining("Invalid slide data")],
    });

    await expect(renderPreview.invoke({ wrong: 123 }, rpcCall)).rejects.toThrow(
      "payloadText",
    );
  });

  test("loads from local folder via source auto-detection and validates bundle type", async () => {
    const dir = createTempTemplateFolder();
    const context = makeWebAppContext({
      "bafy-app": {
        "resources/web/index.html": SAMPLE_INDEX_HTML,
      },
    });

    await runSlideTemplateViewer({
      context,
      source: dir,
    });

    expect(capturedCalls).toHaveLength(1);
    const html = await capturedCalls[0]!.renderFrontend!({
      signal: new AbortController().signal,
    });
    expect(html).toContain("Initial Title");
  });

  test("rejects mismatched bundle types, conflicting options, and bad markers", async () => {
    const wrongTypeContext = makeWebAppContext({
      "bafy-app": {
        "resources/web/index.html": "<html><body>missing markers</body></html>",
      },
      "bafy-wrong": {
        ".bundle.yaml": SAMPLE_BUNDLE_YAML,
        ".bundle-type.yaml": stringifyYaml(slideDeckType),
        "template.yaml": SAMPLE_TEMPLATE_YAML,
      },
      "bafy-template": {
        ".bundle.yaml": SAMPLE_BUNDLE_YAML,
        ".bundle-type.yaml": SAMPLE_TYPE_YAML,
        "template.yaml": SAMPLE_TEMPLATE_YAML,
        "template.mjs": SAMPLE_ENTRY_MJS,
        "style.css": SAMPLE_STYLE_CSS,
      },
    });

    await expect(
      loadSlideTemplateBundle(
        { context: wrongTypeContext, contentCid: "bafy-wrong" },
        new AbortController().signal,
      ),
    ).rejects.toThrow("Content Bundle type does not match slide-template");

    await expect(
      loadSlideTemplateBundle(
        { context: wrongTypeContext },
        new AbortController().signal,
      ),
    ).rejects.toThrow("Provide exactly one Content Bundle CID or local folder");

    await expect(
      runSlideTemplateViewer({
        context: wrongTypeContext,
        source: "bafy-template",
        contentCid: "bafy-template",
      }),
    ).rejects.toThrow(
      "Viewer source cannot be combined with folder or contentCid",
    );

    await runSlideTemplateViewer({
      context: wrongTypeContext,
      contentCid: "bafy-template",
    });
    await expect(
      capturedCalls[0]!.renderFrontend!({
        signal: new AbortController().signal,
      }),
    ).rejects.toThrow("Frontend requires exactly one viewer and state marker");

    await expect(
      runSlideTemplateViewer({
        context: wrongTypeContext,
        source: "",
      }),
    ).rejects.toThrow("Viewer source must contain 1..4096 characters");

    const dir = createTempTemplateFolder();
    const regularFile = join(dir, "template.yaml");
    await expect(
      runSlideTemplateViewer({
        context: wrongTypeContext,
        source: regularFile,
      }),
    ).rejects.toThrow("Viewer source exists but is not a directory");

    await expect(
      loadSlideTemplateBundle(
        { context: wrongTypeContext, folder: regularFile },
        new AbortController().signal,
      ),
    ).rejects.toThrow(
      "Viewer folder must be a real directory, not a symbolic link",
    );
  });
});
