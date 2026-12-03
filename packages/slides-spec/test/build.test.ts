import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { CarReader } from "@ipld/car";
import { openBundle } from "@ipab/bundle";
import { afterEach, describe, expect, test } from "vitest";
import {
  SLIDE_DECK_PROTOCOL_VERSION,
  SLIDE_TEMPLATE_PROTOCOL_VERSION,
  createDefaultHostModules,
  discoverMountedTemplates,
  loadSlideTemplateFromSource,
  renderSlideToHtml,
  stringifySlideDeck,
  stringifySlideTemplate,
} from "../src/index.js";
import {
  assembleSelfContainedDeck,
  buildSlideTemplateBundle,
  buildSlideTemplateModule,
} from "../src/build.js";

const createdDirs: string[] = [];

async function makeWorkDir(label: string): Promise<string> {
  const dir = path.resolve(
    import.meta.dirname,
    "..",
    `.test-tmp-${label}-${randomUUID().slice(0, 8)}`,
  );
  await mkdir(dir, { recursive: true });
  createdDirs.push(dir);
  return dir;
}

afterEach(async () => {
  while (createdDirs.length > 0) {
    const dir = createdDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function openCarBundle(carPath: string) {
  const carBytes = await readFile(carPath);
  const reader = await CarReader.fromBytes(carBytes);
  const roots = await reader.getRoots();
  const root = roots[0]!;
  return openBundle(root, {
    async resolveCid(cid) {
      const block = await reader.get(cid);
      if (!block) throw new Error(`Missing block ${cid.toString()}`);
      return block.bytes;
    },
  });
}

describe("buildSlideTemplateModule", { tags: ["unit"] }, () => {
  test("bundles TSX without React into a host-injected ESM factory", async () => {
    const work = await makeWorkDir("mod");
    const entryFile = path.join(work, "index.tsx");
    const outfile = path.join(work, "dist", "index.mjs");

    await writeFile(
      entryFile,
      `
      import { useId } from "react";
      import { formatBadge } from "custom-badge";

      interface Props {
        data: { heading: string };
        meta: { deckTitle: string };
      }

      export default function HeroSlide({ data, meta }: Props) {
        const id = useId();
        return (
          <div id={id} className="hero">
            <h1>{data.heading}</h1>
            <span>{formatBadge(meta.deckTitle)}</span>
          </div>
        );
      }
      `,
      "utf8",
    );

    const built = await buildSlideTemplateModule({
      entryFile,
      outfile,
      externalModules: ["custom-badge"],
    });

    expect(built.outfile).toBe(outfile);
    expect(built.bytes).toBeGreaterThan(0);

    const source = await readFile(outfile, "utf8");
    // Ensure React itself is not bundled
    expect(source).not.toContain("react.production");
    expect(source).toContain(
      "export default function createSlideTemplate(host)",
    );

    const host = createDefaultHostModules({
      "custom-badge": {
        formatBadge: (value: string) => `[${value}]`,
      },
    });
    const component = await loadSlideTemplateFromSource(source, host);
    const html = renderSlideToHtml(
      component,
      {
        data: { heading: "Modular Slides" },
        resolveAsset: (p) => p,
        meta: {
          slideId: "s1",
          slideIndex: 0,
          slideCount: 1,
          deckTitle: "IPAB",
          templateId: "hero",
        },
      },
      host,
    );
    expect(html).toContain("<h1>Modular Slides</h1>");
    expect(html).toContain("<span>[IPAB]</span>");

    // Requesting an unavailable host module fails clearly
    const missingHost = createDefaultHostModules();
    await expect(
      loadSlideTemplateFromSource(source, missingHost),
    ).rejects.toThrow(/unavailable host module: custom-badge/);
  });

  test("rejects entry that does not default-export a component function", async () => {
    const work = await makeWorkDir("bad-mod");
    const entryFile = path.join(work, "index.ts");
    const outfile = path.join(work, "dist", "index.mjs");
    await writeFile(
      entryFile,
      "export default { notAFunction: true };\n",
      "utf8",
    );

    await buildSlideTemplateModule({ entryFile, outfile });
    const source = await readFile(outfile, "utf8");
    await expect(
      loadSlideTemplateFromSource(source, createDefaultHostModules()),
    ).rejects.toThrow(/must default-export a React component function/);
  });
});

describe(
  "buildSlideTemplateBundle & assembleSelfContainedDeck",
  { tags: ["unit"] },
  () => {
    test("builds a slide-template bundle + CAR and assembles a self-contained slide-deck bundle + CAR", async () => {
      const work = await makeWorkDir("e2e");
      const tplSrcDir = path.join(work, "tpl-src");
      const tplOutDir = path.join(work, "tpl-out");
      const tplCar = path.join(work, "hero.car");

      await mkdir(path.join(tplSrcDir, "src"), { recursive: true });
      await mkdir(path.join(tplSrcDir, "assets"), { recursive: true });

      await writeFile(
        path.join(tplSrcDir, "template.yaml"),
        stringifySlideTemplate({
          version: SLIDE_TEMPLATE_PROTOCOL_VERSION,
          id: "hero",
          title: "Hero Slide",
          description: "Bold opening slide",
          whenToUse: "Use for cover slides",
          runtime: { react: "^19.0.0", modules: [] },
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
            heading: "Hello IPAB",
            subtitle: "Self-contained slides",
          },
        }),
        "utf8",
      );

      await writeFile(
        path.join(tplSrcDir, "src", "index.tsx"),
        `
      interface Data { heading: string; subtitle?: string }
      export default function Hero({ data }: { data: Data }) {
        return (
          <section className="hero">
            <h1>{data.heading}</h1>
            {data.subtitle ? <p>{data.subtitle}</p> : null}
          </section>
        );
      }
      `,
        "utf8",
      );

      await writeFile(
        path.join(tplSrcDir, "src", "style.css"),
        ".hero h1 { color: var(--slide-primary); }\n",
        "utf8",
      );
      await writeFile(
        path.join(tplSrcDir, "assets", "badge.txt"),
        "sample-asset",
        "utf8",
      );

      const tplBuilt = await buildSlideTemplateBundle({
        sourceDir: tplSrcDir,
        outDir: tplOutDir,
        outCar: tplCar,
      });
      expect(tplBuilt.manifest.id).toBe("hero");
      expect(tplBuilt.carPath).toBe(tplCar);
      expect(tplBuilt.cid).toBeTruthy();

      // Verify template CAR opens cleanly with @ipab/bundle!
      const openedTpl = await openCarBundle(tplCar);
      expect(openedTpl.validation.status).toBe("validated");
      expect(openedTpl.files).toContain("impl/index.mjs");
      expect(openedTpl.files).toContain("impl/style.css");
      expect(openedTpl.files).toContain("assets/badge.txt");

      // Now assemble a self-contained slide-deck bundle + CAR
      const deckYamlPath = path.join(work, "deck.yaml");
      const deckAssetsDir = path.join(work, "deck-assets");
      const deckOutDir = path.join(work, "deck-out");
      const deckCar = path.join(work, "deck.car");

      await mkdir(deckAssetsDir, { recursive: true });
      await writeFile(path.join(deckAssetsDir, "logo.svg"), "<svg/>", "utf8");
      await writeFile(
        deckYamlPath,
        stringifySlideDeck({
          version: SLIDE_DECK_PROTOCOL_VERSION,
          title: "Open Slides Deck",
          description: "Demo deck",
          plan: "Deck-level storyline",
          sections: [
            {
              id: "sec-intro",
              title: "Introduction",
              plan: "Set context",
              slides: [
                {
                  id: "cover",
                  template: "hero",
                  notes: "Opening remarks",
                  plan: "Keep punchy",
                  data: { heading: "Open Slides", subtitle: "On IPFS" },
                },
              ],
            },
            {
              id: "sec-closing",
              title: "Closing",
              slides: [
                {
                  id: "wrap",
                  template: "hero",
                  data: { heading: "Thank You" },
                },
              ],
            },
          ],
        }),
        "utf8",
      );

      const deckBuilt = await assembleSelfContainedDeck({
        deckYamlPath,
        assetsDir: deckAssetsDir,
        templates: { hero: tplOutDir },
        outDir: deckOutDir,
        outCar: deckCar,
      });
      expect(deckBuilt.deck.title).toBe("Open Slides Deck");
      expect(deckBuilt.carPath).toBe(deckCar);
      expect(deckBuilt.cid).toBeTruthy();

      // Verify deck CAR opens cleanly with @ipab/bundle and contains mounted template!
      const openedDeck = await openCarBundle(deckCar);
      expect(openedDeck.validation.status).toBe("validated");
      expect(openedDeck.files).toContain("deck.yaml");
      expect(openedDeck.files).toContain("assets/logo.svg");
      expect(discoverMountedTemplates(openedDeck.files)).toEqual(["hero"]);

      // Non-first section invalid template and invalid slide data abort assembly (TS-BD-03)
      await expect(
        assembleSelfContainedDeck({
          deck: {
            version: SLIDE_DECK_PROTOCOL_VERSION,
            title: "Bad Second Section Template",
            sections: [
              {
                id: "sec-1",
                title: "First",
                slides: [
                  { id: "s1", template: "hero", data: { heading: "Valid" } },
                ],
              },
              {
                id: "sec-2",
                title: "Second",
                slides: [
                  { id: "s2", template: "missing-tpl", data: { heading: "X" } },
                ],
              },
            ],
          },
          templates: { hero: tplOutDir },
          outDir: path.join(work, "deck-bad-tpl"),
        }),
      ).rejects.toThrow(/references unmounted template "missing-tpl"/);

      await expect(
        assembleSelfContainedDeck({
          deck: {
            version: SLIDE_DECK_PROTOCOL_VERSION,
            title: "Bad Second Section Data",
            sections: [
              {
                id: "sec-1",
                title: "First",
                slides: [
                  { id: "s1", template: "hero", data: { heading: "Valid" } },
                ],
              },
              {
                id: "sec-2",
                title: "Second",
                slides: [{ id: "s2", template: "hero", data: { heading: "" } }],
              },
            ],
          },
          templates: { hero: tplOutDir },
          outDir: path.join(work, "deck-bad-data"),
        }),
      ).rejects.toThrow(/Invalid slide data for template "hero"/);
    });

    test("buildSlideTemplateBundle supports prebuilt JS entry and reports missing entry/style", async () => {
      const work = await makeWorkDir("tpl-edge");
      const tplSrcDir = path.join(work, "tpl-prebuilt");
      const tplOutDir = path.join(work, "tpl-prebuilt-out");
      await mkdir(path.join(tplSrcDir, "impl"), { recursive: true });

      await writeFile(
        path.join(tplSrcDir, "template.yaml"),
        stringifySlideTemplate({
          version: SLIDE_TEMPLATE_PROTOCOL_VERSION,
          id: "prebuilt",
          title: "Prebuilt",
          description: "Prebuilt JS template",
          whenToUse: "Testing prebuilt copy",
          runtime: { react: "^19.0.0" },
          implementation: { entry: "impl/index.mjs" },
          schema: { type: "object" },
          example: {},
        }),
        "utf8",
      );
      await writeFile(
        path.join(tplSrcDir, "impl", "index.mjs"),
        `export default function (host) { return () => host.React.createElement("div", null, "ok"); }\n`,
        "utf8",
      );
      await writeFile(
        path.join(tplSrcDir, "impl", "style.css"),
        ".prebuilt { padding: 1rem; }\n",
        "utf8",
      );
      await writeFile(
        path.join(tplSrcDir, "template.yaml"),
        stringifySlideTemplate({
          version: SLIDE_TEMPLATE_PROTOCOL_VERSION,
          id: "prebuilt",
          title: "Prebuilt",
          description: "Prebuilt JS template",
          whenToUse: "Testing prebuilt copy",
          runtime: { react: "^19.0.0" },
          implementation: {
            entry: "impl/index.mjs",
            styles: ["impl/style.css"],
          },
          schema: { type: "object" },
          example: {},
        }),
        "utf8",
      );

      const built = await buildSlideTemplateBundle({
        sourceDir: tplSrcDir,
        outDir: tplOutDir,
      });
      expect(built.carPath).toBeUndefined();
      expect(built.cid).toBeUndefined();

      // Assemble a deck without outCar
      const deckNoCar = await assembleSelfContainedDeck({
        deck: {
          version: SLIDE_DECK_PROTOCOL_VERSION,
          title: "No CAR Deck",
          sections: [
            {
              id: "sec-1",
              title: "Main",
              slides: [{ id: "s1", template: "prebuilt", data: {} }],
            },
          ],
        },
        templates: { prebuilt: tplOutDir },
        outDir: path.join(work, "deck-no-car"),
      });
      expect(deckNoCar.carPath).toBeUndefined();
      expect(deckNoCar.cid).toBeUndefined();

      // 0-slide outline deck assembly works both with no templates and with mounted templates (TS-BD-02)
      const outlineNoTemplates = await assembleSelfContainedDeck({
        deck: {
          version: SLIDE_DECK_PROTOCOL_VERSION,
          title: "Outline Only",
          sections: [{ id: "sec-1", title: "Draft", plan: "TBD", slides: [] }],
        },
        templates: {},
        outDir: path.join(work, "deck-outline-empty"),
      });
      expect(outlineNoTemplates.deck.sections).toHaveLength(1);

      const outlineWithTemplates = await assembleSelfContainedDeck({
        deck: {
          version: SLIDE_DECK_PROTOCOL_VERSION,
          title: "Outline With Prebuilt",
          sections: [{ id: "sec-1", title: "Draft", plan: "TBD", slides: [] }],
        },
        templates: { prebuilt: tplOutDir },
        outDir: path.join(work, "deck-outline-prebuilt"),
      });
      expect(outlineWithTemplates.deck.sections).toHaveLength(1);
      const mountedTemplateYaml = await readFile(
        path.join(
          work,
          "deck-outline-prebuilt",
          "templates",
          "prebuilt",
          "template.yaml",
        ),
        "utf8",
      );
      expect(mountedTemplateYaml).toContain("id: prebuilt");

      // Missing style file fails
      await writeFile(
        path.join(tplSrcDir, "template.yaml"),
        stringifySlideTemplate({
          version: SLIDE_TEMPLATE_PROTOCOL_VERSION,
          id: "prebuilt",
          title: "Prebuilt",
          description: "Prebuilt JS template",
          whenToUse: "Testing missing style",
          runtime: { react: "^19.0.0" },
          implementation: {
            entry: "impl/index.mjs",
            styles: ["impl/missing.css"],
          },
          schema: { type: "object" },
          example: {},
        }),
        "utf8",
      );
      await expect(
        buildSlideTemplateBundle({
          sourceDir: tplSrcDir,
          outDir: path.join(work, "out-missing-style"),
        }),
      ).rejects.toThrow(/Missing style file/);

      // Missing entry fails
      const emptySrc = path.join(work, "empty-src");
      await mkdir(emptySrc, { recursive: true });
      await writeFile(
        path.join(emptySrc, "template.yaml"),
        stringifySlideTemplate({
          version: SLIDE_TEMPLATE_PROTOCOL_VERSION,
          id: "no-entry",
          title: "No Entry",
          description: "Missing entry",
          whenToUse: "Test",
          runtime: { react: "^19.0.0" },
          implementation: { entry: "impl/index.mjs" },
          schema: { type: "object" },
          example: {},
        }),
        "utf8",
      );
      await expect(
        buildSlideTemplateBundle({
          sourceDir: emptySrc,
          outDir: path.join(work, "out-no-entry"),
        }),
      ).rejects.toThrow(/Cannot find slide template entry source/);
    });

    test("assembleSelfContainedDeck validates inputs, aliases, mounted files, and slide data", async () => {
      const work = await makeWorkDir("deck-edge");

      // Neither deck nor deckYamlPath
      await expect(
        assembleSelfContainedDeck({
          templates: {},
          outDir: path.join(work, "out1"),
        }),
      ).rejects.toThrow(/requires either deck or deckYamlPath/);

      // Invalid alias
      await expect(
        assembleSelfContainedDeck({
          deck: {
            version: SLIDE_DECK_PROTOCOL_VERSION,
            title: "Bad Alias",
            sections: [],
          },
          templates: { BAD_ALIAS: work },
          outDir: path.join(work, "out2"),
        }),
      ).rejects.toThrow(/Invalid template alias/);

      // Unmounted template referenced by slide
      await expect(
        assembleSelfContainedDeck({
          deck: {
            version: SLIDE_DECK_PROTOCOL_VERSION,
            title: "Missing Template",
            sections: [
              {
                id: "sec-1",
                title: "S1",
                slides: [{ id: "s1", template: "hero", data: {} }],
              },
            ],
          },
          templates: {},
          outDir: path.join(work, "out3"),
        }),
      ).rejects.toThrow(/references unmounted template "hero"/);

      // Mounted template missing entry file
      const brokenTplDir = path.join(work, "broken-tpl");
      await mkdir(brokenTplDir, { recursive: true });
      await writeFile(
        path.join(brokenTplDir, "template.yaml"),
        stringifySlideTemplate({
          version: SLIDE_TEMPLATE_PROTOCOL_VERSION,
          id: "broken",
          title: "Broken",
          description: "Missing impl",
          whenToUse: "Test",
          runtime: { react: "^19.0.0" },
          implementation: { entry: "impl/index.mjs" },
          schema: { type: "object" },
          example: {},
        }),
        "utf8",
      );
      await expect(
        assembleSelfContainedDeck({
          deck: {
            version: SLIDE_DECK_PROTOCOL_VERSION,
            title: "Broken Deck",
            sections: [],
          },
          templates: { broken: brokenTplDir },
          outDir: path.join(work, "out4"),
        }),
      ).rejects.toThrow(/is missing entry/);

      // Mounted template with entry present but missing style file
      await mkdir(path.join(brokenTplDir, "impl"), { recursive: true });
      await writeFile(
        path.join(brokenTplDir, "impl", "index.mjs"),
        "export default () => () => null;\n",
        "utf8",
      );
      await writeFile(
        path.join(brokenTplDir, "template.yaml"),
        stringifySlideTemplate({
          version: SLIDE_TEMPLATE_PROTOCOL_VERSION,
          id: "broken",
          title: "Broken",
          description: "Missing style",
          whenToUse: "Test",
          runtime: { react: "^19.0.0" },
          implementation: {
            entry: "impl/index.mjs",
            styles: ["impl/missing.css"],
          },
          schema: { type: "object" },
          example: {},
        }),
        "utf8",
      );
      await expect(
        assembleSelfContainedDeck({
          deck: {
            version: SLIDE_DECK_PROTOCOL_VERSION,
            title: "Broken Style Deck",
            sections: [],
          },
          templates: { broken: brokenTplDir },
          outDir: path.join(work, "out5"),
        }),
      ).rejects.toThrow(/is missing style/);
    });
  },
);
