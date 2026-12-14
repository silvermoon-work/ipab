import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { importer } from "ipfs-unixfs-importer";
import * as dagPb from "@ipld/dag-pb";
import * as dagCbor from "@ipld/dag-cbor";
import { CID } from "multiformats/cid";
import { sha256 } from "multiformats/hashes/sha2";
import * as bundleExports from "../src/index.js";
import * as dataExports from "../src/data.js";
import {
  ALLOWED_THUMBNAIL_MIME_TYPES,
  ContentBundleError,
  bundleLimits,
  canonicalJson,
  detectSafeThumbnailMime,
  encodeSchema,
  normalizeBundleManifest,
  normalizeBundlePreview,
  openBundle,
  parseBundleManifest,
  parseBundlePreview,
  readBundleCardPreview,
  readBundleCardPreviews,
  readBundleThumbnail,
  resolveBundleLimits,
  validateBundleThumbnailPath,
  validateContentBundle,
} from "../src/index.js";
import type { BundleManifest, JsonSchema } from "../src/index.js";

const text = (value: string) => new TextEncoder().encode(value);
const json = (value: unknown) => canonicalJson(value);

// Minimal deterministic valid 1x1 static raster fixtures
const VALID_PNG = Uint8Array.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52, 0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x06,
  0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x44,
  0x41, 0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00, 0x05, 0x00, 0x01, 0x0d,
  0x0a, 0x2d, 0xb4, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae, 0x42,
  0x60, 0x82,
]);

const VALID_JPEG = Uint8Array.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01,
  0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00, 0xff, 0xd9,
]);

const VALID_WEBP = Uint8Array.from([
  0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56,
  0x50, 0x38, 0x4c, 0x0d, 0x00, 0x00, 0x00, 0x2f, 0x00, 0x00, 0x00, 0x10, 0x07,
  0x10, 0x11, 0x11, 0x88, 0x88, 0xfe, 0x07, 0x00,
]);

function makeFtyp(
  majorBrand: string,
  compatibleBrands: readonly string[],
  overrideSize?: number,
): Uint8Array {
  const size = 16 + compatibleBrands.length * 4;
  const bytes = new Uint8Array(size);
  const declared = overrideSize ?? size;
  bytes[0] = (declared >>> 24) & 0xff;
  bytes[1] = (declared >>> 16) & 0xff;
  bytes[2] = (declared >>> 8) & 0xff;
  bytes[3] = declared & 0xff;
  bytes.set(text("ftyp"), 4);
  bytes.set(text(majorBrand), 8);
  compatibleBrands.forEach((brand, index) => {
    bytes.set(text(brand), 16 + index * 4);
  });
  return bytes;
}

const VALID_AVIF = makeFtyp("avif", ["mif1", "miaf"]);
const VALID_AVIF_MIF1 = makeFtyp("mif1", ["avif", "miaf"]);
const ANIMATED_AVIF_MAJOR = makeFtyp("avis", ["avif", "mif1"]);
const ANIMATED_AVIF_COMPAT = makeFtyp("avif", ["avis", "mif1"]);

const DEFAULT_TYPE_SCHEMA: JsonSchema = {
  type: "object",
  required: ["body"],
  properties: { body: { type: "string" } },
};

async function buildTree(files: Record<string, Uint8Array>) {
  const blocks = new Map<string, Uint8Array>();
  const fileCids = new Map<string, CID>();
  let root: CID | undefined;
  for await (const item of importer(
    Object.entries(files).map(([path, content]) => ({ path, content })),
    {
      put(cid, bytes) {
        if (!(bytes instanceof Uint8Array))
          throw new Error("Unexpected block bytes.");
        blocks.set(cid.toString(), bytes);
        return Promise.resolve(cid);
      },
    },
    { cidVersion: 1, rawLeaves: true, wrapWithDirectory: true },
  )) {
    if (item.path) fileCids.set(item.path, item.cid);
    root = item.cid;
  }
  if (!root) throw new Error("Empty tree.");
  const calls: string[] = [];
  const resolveCid = (cid: CID, options: { signal?: AbortSignal } = {}) => {
    options.signal?.throwIfAborted();
    calls.push(cid.toString());
    const bytes = blocks.get(cid.toString());
    if (!bytes) throw new Error(`Missing block: ${cid.toString()}`);
    return Promise.resolve(bytes);
  };
  return { root, blocks, fileCids, calls, resolveCid };
}

async function buildBundleFixture(
  manifest: Record<string, unknown>,
  extraFiles: Record<string, Uint8Array> = {},
  options: {
    contentType?: string;
    schema?: JsonSchema;
    entryBytes?: Uint8Array;
  } = {},
) {
  const typePath =
    typeof manifest.type === "string" ? manifest.type : ".bundle-type.yaml";
  const entryPath =
    typeof manifest.entry === "string" ? manifest.entry : "note.json";
  const contentType = options.contentType ?? "application/json";
  const typeDef =
    options.schema === undefined
      ? { contentType }
      : { contentType, schema: options.schema };
  const files: Record<string, Uint8Array> = {
    ".bundle.yaml": json(manifest),
    [typePath]: json(typeDef),
    [entryPath]: options.entryBytes ?? json({ body: "hello" }),
    ...extraFiles,
  };
  return buildTree(files);
}

async function readDirectoryFiles(
  dir: string,
): Promise<Record<string, Uint8Array>> {
  const result: Record<string, Uint8Array> = {};
  const walk = async (current: string): Promise<void> => {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
      } else if (entry.isFile()) {
        const rel = relative(dir, full).replace(/\\/g, "/");
        result[rel] = new Uint8Array(await readFile(full));
      }
    }
  };
  await walk(dir);
  return result;
}

function paddedPng(targetSize: number): Uint8Array {
  const bytes = new Uint8Array(targetSize);
  bytes.set(VALID_PNG, 0);
  return bytes;
}

function sizedPreviewYaml(targetSize: number): Uint8Array {
  const header = "title: Sized Card\ndescription: Boundary test\n# ";
  const prefix = text(header);
  const padLen = targetSize - prefix.byteLength - 1;
  if (padLen < 0) throw new Error("Target size too small");
  return text(`${header}${"a".repeat(padLen)}\n`);
}

describe(
  "card preview metadata protocol (TC-C01..TC-C13)",
  { tags: ["unit"] },
  () => {
    it("TC-C01: preserves legacy manifest parsing, validation, and TID invariance", async () => {
      const legacyYaml = text(
        [
          "title: Legacy Note",
          "description: Existing artifact without preview",
          "entry: note.json",
          "type: .bundle-type.yaml",
          "",
        ].join("\n"),
      );
      const parsed = parseBundleManifest(legacyYaml);
      expect(parsed).toEqual({
        title: "Legacy Note",
        description: "Existing artifact without preview",
        entry: "note.json",
        type: ".bundle-type.yaml",
      });
      expect(Object.hasOwn(parsed, "preview")).toBe(false);
      expect(Object.keys(parsed)).toEqual([
        "title",
        "description",
        "entry",
        "type",
      ]);

      const legacyBundle = await buildBundleFixture(
        {
          title: "Legacy Note",
          description: "Existing artifact without preview",
          entry: "note.json",
          type: ".bundle-type.yaml",
        },
        {},
        { schema: DEFAULT_TYPE_SCHEMA },
      );
      const openedLegacy = await openBundle(legacyBundle.root, legacyBundle);
      expect(openedLegacy.preview).toBeNull();
      expect(openedLegacy.validation.status).toBe("validated");
      const validatedLegacy = await validateContentBundle(
        legacyBundle.root,
        openedLegacy.schema,
        legacyBundle,
      );
      expect(validatedLegacy.preview).toBeNull();

      const previewedBundle = await buildBundleFixture(
        {
          title: "Legacy Note",
          description: "Existing artifact without preview",
          entry: "note.json",
          type: ".bundle-type.yaml",
          preview: ".bundle-preview.yaml",
        },
        {
          ".bundle-preview.yaml": text("title: Card Override\n"),
        },
        { schema: DEFAULT_TYPE_SCHEMA },
      );
      const openedPreviewed = await openBundle(
        previewedBundle.root,
        previewedBundle,
      );
      expect(openedPreviewed.schemaKey).toBe(openedLegacy.schemaKey);
      expect(openedPreviewed.schema.cid.toString()).toBe(
        openedLegacy.schema.cid.toString(),
      );

      // Built-in repo samples remain readable and have preview: null
      const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
      for (const sample of [
        "bundles/open-note/content",
        "bundles/open-note/content-v2",
      ]) {
        const files = await readDirectoryFiles(join(repoRoot, sample));
        const sampleTree = await buildTree(files);
        const bundle = await openBundle(sampleTree.root, sampleTree);
        expect(bundle.preview).toBeNull();
        expect(Object.hasOwn(bundle.manifest, "preview")).toBe(false);
        expect(bundle.schemaKey).toBe(bundle.schema.cid.toString());
      }
    });

    it("TC-C02: normalizes explicit manifest.preview and rejects invalid values/paths/conflicts", () => {
      const base = {
        title: "Plan",
        description: "Q2",
        entry: "plan.json",
        type: ".bundle-type.yaml",
      };

      expect(
        parseBundleManifest(json({ ...base, preview: ".bundle-preview.yaml" })),
      ).toEqual({ ...base, preview: ".bundle-preview.yaml" });
      expect(
        parseBundleManifest(json({ ...base, preview: "meta/card.yaml" })),
      ).toEqual({ ...base, preview: "meta/card.yaml" });

      // Non-string / null / undefined / unknown keys -> MANIFEST_INVALID
      for (const bad of [
        { ...base, preview: null },
        { ...base, preview: 123 },
        { ...base, preview: true },
        { ...base, preview: [] },
        { ...base, preview: {} },
        { ...base, card: ".bundle-preview.yaml" },
        { ...base, thumbnail: "cover.png" },
      ]) {
        expect(() => parseBundleManifest(json(bad))).toThrow(
          ContentBundleError,
        );
        try {
          parseBundleManifest(json(bad));
        } catch (err) {
          expect((err as ContentBundleError).code).toBe("MANIFEST_INVALID");
        }
      }
      expect(() =>
        normalizeBundleManifest({ ...base, preview: undefined }),
      ).toThrow();

      // Unsafe paths -> PATH_INVALID
      for (const badPath of [
        "",
        "   ",
        "../escape.yaml",
        "/etc/passwd",
        "meta\\card.yaml",
        "meta/a?b.yaml",
        "meta/\u0000card.yaml",
      ]) {
        try {
          parseBundleManifest(json({ ...base, preview: badPath }));
          expect.unreachable(`Expected PATH_INVALID for ${badPath}`);
        } catch (err) {
          expect(err).toBeInstanceOf(ContentBundleError);
          expect((err as ContentBundleError).code).toBe("PATH_INVALID");
        }
      }

      // Control path & mutual equality / parent-child conflicts (case-insensitive)
      for (const conflict of [
        { ...base, preview: ".bundle.yaml" },
        { ...base, preview: ".BUNDLE.YAML" },
        { ...base, preview: ".bundle-ignore" },
        { ...base, preview: ".Bundle-Ignore" },
        { ...base, preview: ".bundle-type.yaml" },
        { ...base, preview: ".BUNDLE-TYPE.YAML" },
        { ...base, preview: "plan.json" },
        { ...base, entry: "docs/index.html", preview: "docs" },
        {
          ...base,
          entry: "docs/index.html",
          preview: "docs/index.html/sub.yaml",
        },
        { ...base, type: "schemas/type.yaml", preview: "schemas" },
        {
          ...base,
          type: "schemas/type.yaml",
          preview: "schemas/type.yaml/card.yaml",
        },
      ]) {
        try {
          parseBundleManifest(json(conflict));
          expect.unreachable("Expected conflict error");
        } catch (err) {
          expect(err).toBeInstanceOf(ContentBundleError);
          expect(["MANIFEST_INVALID", "PATH_INVALID"]).toContain(
            (err as ContentBundleError).code,
          );
        }
      }
    });

    it("TC-C03: enforces Explicit-Only Reference and never probes unreferenced .bundle-preview.yaml", async () => {
      const variantA = await buildBundleFixture(
        {
          title: "Manifest Title",
          description: "Manifest Desc",
          entry: "note.json",
          type: ".bundle-type.yaml",
        },
        {
          ".bundle-preview.yaml": text(
            [
              "title: Shadow Preview Title",
              "description: Should Not Load",
              "layout: large",
              "thumbnail:",
              "  path: cover.png",
              "",
            ].join("\n"),
          ),
          "cover.png": VALID_PNG,
        },
        { schema: DEFAULT_TYPE_SCHEMA },
      );
      const shadowPreviewCid = variantA.fileCids
        .get(".bundle-preview.yaml")!
        .toString();
      const coverCid = variantA.fileCids.get("cover.png")!.toString();

      for (const mode of ["graceful", "strict"] as const) {
        variantA.calls.length = 0;
        const card = await readBundleCardPreview(variantA.root, {
          resolveCid: variantA.resolveCid,
          mode,
        });
        expect(card).toMatchObject({
          source: "manifest-fallback",
          title: "Manifest Title",
          description: "Manifest Desc",
          layout: "compact",
          thumbnail: null,
          degradedReason: null,
        });
        expect(variantA.calls).not.toContain(shadowPreviewCid);
        expect(variantA.calls).not.toContain(coverCid);
      }

      const openedA = await openBundle(variantA.root, variantA);
      expect(openedA.preview).toBeNull();
      await expect(
        readBundleThumbnail(variantA.root, variantA),
      ).rejects.toMatchObject({ code: "REFERENCE_INVALID" });

      // Variant B: corrupt unreferenced .bundle-preview.yaml is completely ignored
      const variantB = await buildBundleFixture(
        {
          title: "Manifest Title",
          description: "Manifest Desc",
          entry: "note.json",
          type: ".bundle-type.yaml",
        },
        {
          ".bundle-preview.yaml": text(":::invalid:::\n\t["),
        },
        { schema: DEFAULT_TYPE_SCHEMA },
      );
      const openedB = await openBundle(variantB.root, variantB);
      expect(openedB.preview).toBeNull();
      const cardB = await readBundleCardPreview(variantB.root, variantB);
      expect(cardB.source).toBe("manifest-fallback");
      expect(cardB.degradedReason).toBeNull();

      // No implicit default preview filename constant exported
      const allExportNames = [
        ...Object.keys(bundleExports),
        ...Object.keys(dataExports),
      ];
      expect(allExportNames.some((name) => /DEFAULT_PREVIEW/i.test(name))).toBe(
        false,
      );
      expect(
        Object.values(bundleExports).includes(".bundle-preview.yaml" as never),
      ).toBe(false);
    });

    it("TC-C04: validates parseBundlePreview & normalizeBundlePreview fields, ranges, pairing, and unknown keys", () => {
      const fullYaml = text(
        [
          "title: Q2 产品里程碑计划",
          "description: 覆盖 M4 交付物、跨设备同步验证与发布窗口安排",
          "layout: large",
          "thumbnail:",
          "  path: preview/cover.webp",
          "  alt: Q2 里程碑甘特图缩略图",
          "  width: 1200",
          "  height: 630",
          "",
        ].join("\n"),
      );
      expect(parseBundlePreview(fullYaml)).toEqual({
        title: "Q2 产品里程碑计划",
        description: "覆盖 M4 交付物、跨设备同步验证与发布窗口安排",
        layout: "large",
        thumbnail: {
          path: "preview/cover.webp",
          alt: "Q2 里程碑甘特图缩略图",
          width: 1200,
          height: 630,
        },
      });

      // Boundary positives
      expect(parseBundlePreview(text("{}\n"))).toEqual({});
      expect(
        normalizeBundlePreview({
          title: "t".repeat(200),
          description: "d".repeat(1000),
          layout: "compact",
          thumbnail: {
            path: "cover.png",
            alt: "a".repeat(256),
            width: 1,
            height: 1,
          },
        }),
      ).toMatchObject({
        layout: "compact",
        thumbnail: { width: 1, height: 1 },
      });
      expect(
        normalizeBundlePreview({
          description: "",
          layout: "large",
          thumbnail: {
            path: "cover.png",
            width: 16_384,
            height: 16_384,
          },
        }),
      ).toEqual({
        description: "",
        layout: "large",
        thumbnail: {
          path: "cover.png",
          alt: "",
          width: 16_384,
          height: 16_384,
        },
      });
      expect(
        normalizeBundlePreview({ thumbnail: { path: "cover.png" } }),
      ).toEqual({
        thumbnail: { path: "cover.png", alt: "", width: null, height: null },
      });

      // Reject unknown keys, nulls, out-of-range, unpaired width/height, non-plain objects
      const badObjects: unknown[] = [
        null,
        [],
        "string",
        new Date(),
        { caption: "redundant" },
        { type: "article" },
        { site_name: "ipab" },
        { thumbnail: { path: "cover.png", url: "https://example.com/a.png" } },
        { thumbnail: { path: "cover.png", mimeType: "image/png" } },
        { title: null },
        { title: undefined },
        { description: null },
        { layout: null },
        { thumbnail: null },
        { thumbnail: new Date() },
        { thumbnail: { path: "cover.png", alt: null } },
        { thumbnail: { path: "cover.png", width: null, height: null } },
        { title: "   " },
        { title: "x".repeat(201) },
        { title: "bad\uD800surrogate" },
        { description: "x".repeat(1001) },
        { thumbnail: { path: "cover.png", alt: "x".repeat(257) } },
        { layout: "summary" },
        { layout: "grid" },
        { thumbnail: { path: "cover.png", width: 0, height: 100 } },
        { thumbnail: { path: "cover.png", width: -10, height: 100 } },
        { thumbnail: { path: "cover.png", width: 1.5, height: 100 } },
        { thumbnail: { path: "cover.png", width: 16_385, height: 100 } },
        { thumbnail: { path: "cover.png", width: 100, height: 16_385 } },
        { thumbnail: { path: "cover.png", width: 1200 } },
        { thumbnail: { path: "cover.png", height: 630 } },
        { thumbnail: { alt: "missing path" } },
        { thumbnail: { path: 123 } },
      ];
      for (const bad of badObjects) {
        try {
          normalizeBundlePreview(bad);
          expect.unreachable(`Expected MANIFEST_INVALID for ${String(bad)}`);
        } catch (err) {
          expect(err).toBeInstanceOf(ContentBundleError);
          expect((err as ContentBundleError).code).toBe("MANIFEST_INVALID");
        }
      }

      // Invalid YAML payloads
      for (const badBytes of [
        text("- a\n- b\n"),
        text("plain scalar\n"),
        text("---\ntitle: A\n---\ntitle: B\n"),
        text(":::broken[\n"),
        Uint8Array.of(0xff, 0xfe, 0x00),
      ]) {
        try {
          parseBundlePreview(badBytes);
          expect.unreachable("Expected MANIFEST_INVALID for invalid YAML");
        } catch (err) {
          expect(err).toBeInstanceOf(ContentBundleError);
          expect((err as ContentBundleError).code).toBe("MANIFEST_INVALID");
        }
      }

      expect(() => parseBundlePreview(text("{}"), 0)).toThrow(
        expect.objectContaining({ code: "OPTIONS_INVALID" }),
      );
      expect(() => parseBundlePreview(text("title: Long\n"), 4)).toThrow(
        expect.objectContaining({ code: "LIMIT_EXCEEDED" }),
      );
      // Data subpath re-exports pure helpers cleanly
      expect(dataExports.parseBundlePreview(fullYaml).title).toBe(
        "Q2 产品里程碑计划",
      );
    });

    it("TC-C05: applies override and fallback priority for title, description, layout, and alt", async () => {
      const baseManifest = {
        title: "Manifest Title",
        description: "Manifest Desc",
        entry: "doc.json",
        type: ".bundle-type.yaml",
        preview: ".bundle-preview.yaml",
      };

      const cases = [
        {
          yaml: [
            "title: Card Title",
            "description: Card Desc",
            "layout: compact",
            "thumbnail:",
            "  path: preview/cover.png",
            "  alt: Cover Alt",
            "  width: 800",
            "  height: 450",
          ].join("\n"),
          expected: {
            title: "Card Title",
            description: "Card Desc",
            layout: "compact",
            thumbnail: {
              path: "preview/cover.png",
              mimeType: "image/png",
              bytes: VALID_PNG.byteLength,
              alt: "Cover Alt",
              width: 800,
              height: 450,
            },
          },
        },
        {
          yaml: "thumbnail:\n  path: preview/cover.png\n",
          expected: {
            title: "Manifest Title",
            description: "Manifest Desc",
            layout: "large",
            thumbnail: {
              path: "preview/cover.png",
              mimeType: "image/png",
              bytes: VALID_PNG.byteLength,
              alt: "",
              width: null,
              height: null,
            },
          },
        },
        {
          yaml: "title: Text Only Card\n",
          expected: {
            title: "Text Only Card",
            description: "Manifest Desc",
            layout: "compact",
            thumbnail: null,
          },
        },
        {
          yaml: "{}\n",
          expected: {
            title: "Manifest Title",
            description: "Manifest Desc",
            layout: "compact",
            thumbnail: null,
          },
        },
        {
          yaml: 'description: ""\n',
          expected: {
            title: "Manifest Title",
            description: "",
            layout: "compact",
            thumbnail: null,
          },
        },
      ];

      for (const item of cases) {
        const f = await buildBundleFixture(baseManifest, {
          ".bundle-preview.yaml": text(item.yaml),
          "preview/cover.png": VALID_PNG,
        });
        const card = await readBundleCardPreview(f.root, f);
        expect(card).toMatchObject({
          source: "preview-file",
          degradedReason: null,
          ...item.expected,
        });
      }

      // Empty manifest description with omitted preview description -> ""
      const emptyDesc = await buildBundleFixture(
        {
          title: "Only Title",
          entry: "doc.json",
          type: ".bundle-type.yaml",
          preview: ".bundle-preview.yaml",
        },
        { ".bundle-preview.yaml": text("{}\n") },
      );
      expect(
        (await readBundleCardPreview(emptyDesc.root, emptyDesc)).description,
      ).toBe("");
    });

    it("TC-C06: validates PNG/JPEG/WebP/AVIF dual extension+magic and allows reusing image manifest.entry", async () => {
      const samples = [
        { path: "preview/cover.png", bytes: VALID_PNG, mime: "image/png" },
        { path: "preview/COVER.PNG", bytes: VALID_PNG, mime: "image/png" },
        { path: "preview/photo.jpg", bytes: VALID_JPEG, mime: "image/jpeg" },
        { path: "preview/photo.JPEG", bytes: VALID_JPEG, mime: "image/jpeg" },
        { path: "preview/card.webp", bytes: VALID_WEBP, mime: "image/webp" },
        { path: "preview/hero.avif", bytes: VALID_AVIF, mime: "image/avif" },
        {
          path: "preview/hero2.AVIF",
          bytes: VALID_AVIF_MIF1,
          mime: "image/avif",
        },
        {
          path: "preview/eof.avif",
          bytes: makeFtyp("avif", ["mif1"], 0),
          mime: "image/avif",
        },
      ] as const;

      for (const sample of samples) {
        expect(detectSafeThumbnailMime(sample.bytes, sample.path)).toBe(
          sample.mime,
        );
        const f = await buildBundleFixture(
          {
            title: "Media",
            entry: "note.json",
            type: ".bundle-type.yaml",
            preview: ".bundle-preview.yaml",
          },
          {
            ".bundle-preview.yaml": text(
              `thumbnail:\n  path: ${sample.path}\n  alt: Sample\n`,
            ),
            [sample.path]: sample.bytes,
          },
        );
        const card = await readBundleCardPreview(f.root, f);
        expect(card).toMatchObject({
          source: "preview-file",
          degradedReason: null,
          layout: "large",
          thumbnail: {
            path: sample.path,
            mimeType: sample.mime,
            bytes: sample.bytes.byteLength,
            alt: "Sample",
          },
        });
        const thumb = await readBundleThumbnail(f.root, f);
        expect(thumb.mimeType).toBe(sample.mime);
        expect(thumb.bytes).toEqual(sample.bytes);
      }

      // Image artifact reusing manifest.entry without duplicating bytes
      const imgManifest: BundleManifest = {
        title: "Architecture",
        description: "",
        entry: "diagram.png",
        type: ".bundle-type.yaml",
        preview: ".bundle-preview.yaml",
      };
      expect(validateBundleThumbnailPath("diagram.png", imgManifest)).toBe(
        "diagram.png",
      );
      const reused = await buildBundleFixture(
        { ...imgManifest },
        {
          ".bundle-preview.yaml": text(
            "thumbnail:\n  path: diagram.png\n  alt: 架构图\n",
          ),
        },
        { contentType: "image/png", entryBytes: VALID_PNG },
      );
      const opened = await openBundle(reused.root, reused);
      expect(opened.files.filter((p) => p === "diagram.png")).toHaveLength(1);
      expect(opened.preview?.thumbnail?.path).toBe("diagram.png");
      const reusedCard = await readBundleCardPreview(reused.root, reused);
      expect(reusedCard.thumbnail?.path).toBe("diagram.png");
      expect((await readBundleThumbnail(reused.root, reused)).bytes).toEqual(
        VALID_PNG,
      );

      // Reused entry exceeding previewThumbnailBytes fails LIMIT_EXCEEDED in openBundle
      const hugeImg = await buildBundleFixture(
        { ...imgManifest },
        {
          ".bundle-preview.yaml": text("thumbnail:\n  path: diagram.png\n"),
        },
        {
          contentType: "image/png",
          entryBytes: paddedPng(bundleLimits.previewThumbnailBytes + 1),
        },
      );
      await expect(openBundle(hugeImg.root, hugeImg)).rejects.toMatchObject({
        code: "LIMIT_EXCEEDED",
        path: "diagram.png",
      });
    });

    it("TC-C07: rejects traversal, absolute, hidden dot segments, and type/preview conflicts", async () => {
      const manifest: BundleManifest = {
        title: "Doc",
        description: "",
        entry: "doc.json",
        type: "schemas/type.yaml",
        preview: "meta/card.yaml",
      };
      const badPaths = [
        "../secret.png",
        "preview/../../etc/passwd",
        "./cover.png",
        "/etc/passwd",
        "preview/cover.png/",
        "",
        "   ",
        "preview//cover.png",
        "preview\\cover.png",
        "https://evil.example/cover.png",
        "data:image/png;base64,iVBOR",
        "preview/a?b.png",
        "preview/a#b.png",
        "preview/a%2fb.png",
        "preview/a\u0000b.png",
        "a".repeat(1025),
        ".bundle.yaml",
        ".bundle-type.yaml",
        ".bundle-preview.yaml",
        ".bundle-ignore",
        ".env",
        "assets/.hidden.png",
        ".cache/cover.png",
        "preview/.sub/cover.png",
        "schemas/type.yaml",
        "SCHEMAS/TYPE.YAML",
        "schemas",
        "schemas/type.yaml/extra.png",
        "meta/card.yaml",
        "META/CARD.YAML",
        "meta",
        "meta/card.yaml/extra.png",
      ];
      for (const badPath of badPaths) {
        try {
          validateBundleThumbnailPath(badPath, manifest);
          expect.unreachable(`Expected PATH_INVALID for ${badPath}`);
        } catch (err) {
          expect(err).toBeInstanceOf(ContentBundleError);
          expect((err as ContentBundleError).code).toBe("PATH_INVALID");
        }
      }
      expect(() =>
        validateBundleThumbnailPath(null as unknown as string, manifest),
      ).toThrow(expect.objectContaining({ code: "PATH_INVALID" }));

      for (const badPath of [
        "../escape.png",
        "/abs/cover.png",
        "assets/.hidden.png",
        "meta/card.yaml",
      ]) {
        const f = await buildBundleFixture(
          { ...manifest },
          {
            "meta/card.yaml": text(
              `title: Valid Title\ndescription: Valid Desc\nlayout: large\nthumbnail:\n  path: ${JSON.stringify(badPath)}\n`,
            ),
          },
        );
        await expect(openBundle(f.root, f)).rejects.toMatchObject({
          code: "PATH_INVALID",
        });
        await expect(readBundleThumbnail(f.root, f)).rejects.toMatchObject({
          code: "PATH_INVALID",
        });
        const card = await readBundleCardPreview(f.root, {
          ...f,
          mode: "graceful",
        });
        expect(card).toMatchObject({
          source: "preview-file",
          title: "Valid Title",
          description: "Valid Desc",
          thumbnail: null,
          layout: "compact",
          degradedReason: "THUMBNAIL_PATH_INVALID",
        });
      }
    });

    it("TC-C08: rejects SVG/GIF/HTML/animated AVIF and extension/magic mismatches", async () => {
      expect(ALLOWED_THUMBNAIL_MIME_TYPES).toEqual([
        "image/png",
        "image/jpeg",
        "image/webp",
        "image/avif",
      ]);

      const unsupportedExtCases = [
        {
          path: "preview/icon.svg",
          bytes: text(
            '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
          ),
        },
        { path: "preview/anim.gif", bytes: text("GIF89a\x01\x00\x01\x00") },
        {
          path: "preview/page.html",
          bytes: text("<!doctype html><script>alert(1)</script>"),
        },
        { path: "preview/app.js", bytes: text("alert(1)") },
        { path: "preview/doc.pdf", bytes: text("%PDF-1.7") },
        { path: "preview/fav.ico", bytes: Uint8Array.of(0, 0, 1, 0, 1, 0) },
        { path: "preview/raw.bmp", bytes: text("BM\x00\x00\x00\x00") },
        { path: "preview/noext", bytes: VALID_PNG },
        { path: "dir.png/noext", bytes: VALID_PNG },
        { path: "preview/trailing.", bytes: VALID_PNG },
      ];

      const magicMismatchCases = [
        {
          path: "preview/fake-html.png",
          bytes: text("<html><script>alert(1)</script></html>"),
        },
        {
          path: "preview/fake-svg.png",
          bytes: text('<svg onload="alert(1)"/>'),
        },
        { path: "preview/png-as-jpg.jpg", bytes: VALID_PNG },
        { path: "preview/jpg-as-webp.webp", bytes: VALID_JPEG },
        { path: "preview/truncated.png", bytes: VALID_PNG.slice(0, 4) },
        { path: "preview/truncated.jpg", bytes: VALID_JPEG.slice(0, 3) },
        { path: "preview/truncated.webp", bytes: VALID_WEBP.slice(0, 8) },
        { path: "preview/truncated.avif", bytes: VALID_AVIF.slice(0, 12) },
        {
          path: "preview/badbox.avif",
          bytes: makeFtyp("avif", ["mif1"], 12),
        },
        {
          path: "preview/badalign.avif",
          bytes: makeFtyp("avif", ["mif1"], 18),
        },
        { path: "preview/mp4.avif", bytes: makeFtyp("isom", ["mp41"]) },
        { path: "preview/animated1.avif", bytes: ANIMATED_AVIF_MAJOR },
        { path: "preview/animated2.avif", bytes: ANIMATED_AVIF_COMPAT },
      ];

      for (const item of unsupportedExtCases) {
        expect(() => detectSafeThumbnailMime(item.bytes, item.path)).toThrow(
          expect.objectContaining({ code: "CONTENT_INVALID" }),
        );
      }
      for (const item of magicMismatchCases) {
        expect(() => detectSafeThumbnailMime(item.bytes, item.path)).toThrow(
          expect.objectContaining({ code: "CONTENT_INVALID" }),
        );
      }

      for (const [sample, expectedReason] of [
        [unsupportedExtCases[0]!, "THUMBNAIL_MIME_UNSUPPORTED"],
        [unsupportedExtCases[1]!, "THUMBNAIL_MIME_UNSUPPORTED"],
        [unsupportedExtCases[7]!, "THUMBNAIL_MIME_UNSUPPORTED"],
        [magicMismatchCases[0]!, "THUMBNAIL_MAGIC_MISMATCH"],
        [magicMismatchCases[2]!, "THUMBNAIL_MAGIC_MISMATCH"],
        [magicMismatchCases[11]!, "THUMBNAIL_MAGIC_MISMATCH"],
        [magicMismatchCases[12]!, "THUMBNAIL_MAGIC_MISMATCH"],
      ] as const) {
        const f = await buildBundleFixture(
          {
            title: "Base",
            entry: "note.json",
            type: ".bundle-type.yaml",
            preview: ".bundle-preview.yaml",
          },
          {
            ".bundle-preview.yaml": text(
              `title: Safe Text\nlayout: large\nthumbnail:\n  path: ${sample.path}\n`,
            ),
            [sample.path]: sample.bytes,
          },
        );
        await expect(readBundleThumbnail(f.root, f)).rejects.toMatchObject({
          code: "CONTENT_INVALID",
        });
        await expect(openBundle(f.root, f)).rejects.toMatchObject({
          code: "CONTENT_INVALID",
        });
        const card = await readBundleCardPreview(f.root, {
          ...f,
          mode: "graceful",
        });
        expect(card).toMatchObject({
          source: "preview-file",
          title: "Safe Text",
          thumbnail: null,
          layout: "compact",
          degradedReason: expectedReason,
        });
      }
    });

    it("TC-C09: enforces 16 KiB preview YAML, 0 B / 512 KiB thumbnail limits, and custom BundleLimits bounds", async () => {
      expect(bundleLimits.previewManifestBytes).toBe(16_384);
      expect(bundleLimits.previewThumbnailBytes).toBe(524_288);

      expect(
        resolveBundleLimits({
          previewManifestBytes: 65_536,
          previewThumbnailBytes: 2 * 1024 * 1024,
        }),
      ).toMatchObject({
        previewManifestBytes: 65_536,
        previewThumbnailBytes: 2 * 1024 * 1024,
      });
      for (const bad of [
        { previewManifestBytes: 65_537 },
        { previewThumbnailBytes: 2 * 1024 * 1024 + 1 },
        { previewManifestBytes: 0 },
        { previewThumbnailBytes: -1 },
        { previewThumbnailBytes: Number.NaN },
      ]) {
        expect(() => resolveBundleLimits(bad)).toThrow(
          expect.objectContaining({ code: "OPTIONS_INVALID" }),
        );
      }

      const baseManifest = {
        title: "Base Title",
        description: "Base Desc",
        entry: "note.json",
        type: ".bundle-type.yaml",
        preview: ".bundle-preview.yaml",
      };

      // Exact 16 KiB preview YAML passes
      const exact16k = await buildBundleFixture(baseManifest, {
        ".bundle-preview.yaml": sizedPreviewYaml(16_384),
      });
      expect((await openBundle(exact16k.root, exact16k)).preview?.title).toBe(
        "Sized Card",
      );
      expect(
        (await readBundleCardPreview(exact16k.root, exact16k)).degradedReason,
      ).toBeNull();

      // 16 KiB + 1 B preview YAML fails strict and degrades graceful
      const over16k = await buildBundleFixture(baseManifest, {
        ".bundle-preview.yaml": sizedPreviewYaml(16_385),
      });
      await expect(openBundle(over16k.root, over16k)).rejects.toMatchObject({
        code: "LIMIT_EXCEEDED",
      });
      await expect(
        readBundleThumbnail(over16k.root, over16k),
      ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
      expect(
        await readBundleCardPreview(over16k.root, {
          ...over16k,
          mode: "graceful",
        }),
      ).toMatchObject({
        source: "manifest-fallback",
        title: "Base Title",
        degradedReason: "PREVIEW_MANIFEST_TOO_LARGE",
      });

      // 0 B thumbnail
      const emptyThumb = await buildBundleFixture(baseManifest, {
        ".bundle-preview.yaml": text(
          "title: Has Text\nthumbnail:\n  path: preview/empty.png\n",
        ),
        "preview/empty.png": new Uint8Array(0),
      });
      await expect(
        openBundle(emptyThumb.root, emptyThumb),
      ).rejects.toMatchObject({ code: "CONTENT_INVALID" });
      await expect(
        readBundleThumbnail(emptyThumb.root, emptyThumb),
      ).rejects.toMatchObject({ code: "CONTENT_INVALID" });
      expect(
        await readBundleCardPreview(emptyThumb.root, emptyThumb),
      ).toMatchObject({
        source: "preview-file",
        title: "Has Text",
        thumbnail: null,
        degradedReason: "THUMBNAIL_EMPTY",
      });

      // Exact 512 KiB PNG passes
      const exact512k = await buildBundleFixture(baseManifest, {
        ".bundle-preview.yaml": text("thumbnail:\n  path: preview/exact.png\n"),
        "preview/exact.png": paddedPng(524_288),
      });
      expect(
        (await openBundle(exact512k.root, exact512k)).preview?.thumbnail?.path,
      ).toBe("preview/exact.png");
      expect(
        (await readBundleCardPreview(exact512k.root, exact512k)).thumbnail
          ?.bytes,
      ).toBe(524_288);
      expect(
        (await readBundleThumbnail(exact512k.root, exact512k)).bytes.byteLength,
      ).toBe(524_288);

      // 512 KiB + 1 B PNG fails default limit
      const over512k = await buildBundleFixture(baseManifest, {
        ".bundle-preview.yaml": text(
          "title: Huge\nthumbnail:\n  path: preview/over.png\n",
        ),
        "preview/over.png": paddedPng(524_289),
      });
      await expect(openBundle(over512k.root, over512k)).rejects.toMatchObject({
        code: "LIMIT_EXCEEDED",
      });
      await expect(
        readBundleThumbnail(over512k.root, over512k),
      ).rejects.toMatchObject({ code: "LIMIT_EXCEEDED" });
      expect(
        await readBundleCardPreview(over512k.root, over512k),
      ).toMatchObject({
        source: "preview-file",
        title: "Huge",
        thumbnail: null,
        degradedReason: "THUMBNAIL_TOO_LARGE",
      });

      // Custom limits allow 32 KiB preview YAML + 1 MiB PNG
      const customLimits = {
        previewManifestBytes: 65_536,
        previewThumbnailBytes: 2 * 1024 * 1024,
      };
      const bigCustom = await buildBundleFixture(baseManifest, {
        ".bundle-preview.yaml": text(
          `title: Custom\nthumbnail:\n  path: preview/1m.png\n# ${"b".repeat(32_700)}\n`,
        ),
        "preview/1m.png": paddedPng(1_048_576),
      });
      const customCard = await readBundleCardPreview(bigCustom.root, {
        ...bigCustom,
        limits: customLimits,
      });
      expect(customCard.degradedReason).toBeNull();
      expect(customCard.thumbnail?.bytes).toBe(1_048_576);
      const customThumb = await readBundleThumbnail(bigCustom.root, {
        ...bigCustom,
        limits: customLimits,
      });
      expect(customThumb.bytes.byteLength).toBe(1_048_576);
    });

    it("TC-C10: skips manifest.entry in readBundleCardPreview and reads only 3 blocks for legacy bundles", async () => {
      const legacy = await buildBundleFixture(
        {
          title: "Legacy Big Entry",
          description: "Skip entry",
          entry: "payload.json",
          type: ".bundle-type.yaml",
        },
        {},
        {
          schema: DEFAULT_TYPE_SCHEMA,
          // Intentionally violates schema and will be removed from blockstore
          entryBytes: text("NOT VALID JSON AT ALL"),
        },
      );
      const entryCid = legacy.fileCids.get("payload.json")!.toString();
      legacy.blocks.delete(entryCid);
      legacy.calls.length = 0;

      const legacyCard = await readBundleCardPreview(legacy.root, legacy);
      expect(legacyCard).toMatchObject({
        source: "manifest-fallback",
        degradedReason: null,
        layout: "compact",
        thumbnail: null,
        contentType: "application/json",
      });
      expect(new Set(legacy.calls).size).toBe(3);
      expect(legacy.calls).not.toContain(entryCid);

      // Bundle with preview + thumbnail also succeeds when entry block is missing
      const withPreview = await buildBundleFixture(
        {
          title: "With Preview",
          entry: "payload.json",
          type: ".bundle-type.yaml",
          preview: ".bundle-preview.yaml",
        },
        {
          ".bundle-preview.yaml": text(
            "title: Fast Card\nthumbnail:\n  path: preview/cover.png\n",
          ),
          "preview/cover.png": VALID_PNG,
        },
        { schema: DEFAULT_TYPE_SCHEMA },
      );
      const withPreviewEntryCid = withPreview.fileCids
        .get("payload.json")!
        .toString();
      withPreview.blocks.delete(withPreviewEntryCid);
      withPreview.calls.length = 0;

      const previewCard = await readBundleCardPreview(
        withPreview.root,
        withPreview,
      );
      expect(previewCard).toMatchObject({
        source: "preview-file",
        title: "Fast Card",
        degradedReason: null,
        layout: "large",
        thumbnail: { path: "preview/cover.png", mimeType: "image/png" },
      });
      expect(withPreview.calls).not.toContain(withPreviewEntryCid);
    });

    it("TC-C11: maps all 11 degradedReason cases in graceful mode and fails closed in strict mode", async () => {
      const base = {
        title: "Base Title",
        description: "Base Desc",
        entry: "note.json",
        type: ".bundle-type.yaml",
        preview: ".bundle-preview.yaml",
      };

      const previewUnavailable = await buildBundleFixture(base, {
        ".bundle-preview.yaml": text("title: Unreachable\n"),
      });
      previewUnavailable.blocks.delete(
        previewUnavailable.fileCids.get(".bundle-preview.yaml")!.toString(),
      );

      const thumbUnavailable = await buildBundleFixture(base, {
        ".bundle-preview.yaml": text(
          "title: Custom Title\ndescription: Custom Desc\nlayout: large\nthumbnail:\n  path: preview/cover.png\n",
        ),
        "preview/cover.png": VALID_PNG,
      });
      thumbUnavailable.blocks.delete(
        thumbUnavailable.fileCids.get("preview/cover.png")!.toString(),
      );

      const previewIsDir = await buildBundleFixture(
        { ...base, preview: "previewdir" },
        { "previewdir/child.txt": text("dir") },
      );
      const thumbIsDir = await buildBundleFixture(base, {
        ".bundle-preview.yaml": text(
          "title: Custom Title\ndescription: Custom Desc\nlayout: large\nthumbnail:\n  path: assets\n",
        ),
        "assets/child.png": VALID_PNG,
      });

      const previewFailureCases = [
        {
          fixture: await buildBundleFixture(base),
          reason: "PREVIEW_MANIFEST_MISSING" as const,
          strictCode: "REFERENCE_INVALID" as const,
        },
        {
          fixture: previewIsDir,
          reason: "PREVIEW_MANIFEST_MISSING" as const,
          strictCode: "REFERENCE_INVALID" as const,
        },
        {
          fixture: await buildBundleFixture(base, {
            ".bundle-preview.yaml": text(
              "title: X\nthumbnail:\n  path: preview/a.png\n  width: 100\n",
            ),
          }),
          reason: "PREVIEW_MANIFEST_INVALID" as const,
          strictCode: "MANIFEST_INVALID" as const,
        },
        {
          fixture: await buildBundleFixture(base, {
            ".bundle-preview.yaml": sizedPreviewYaml(16_385),
          }),
          reason: "PREVIEW_MANIFEST_TOO_LARGE" as const,
          strictCode: "LIMIT_EXCEEDED" as const,
        },
        {
          fixture: previewUnavailable,
          reason: "PREVIEW_UNAVAILABLE" as const,
          strictCode: "CONTENT_UNAVAILABLE" as const,
        },
      ];

      for (const tc of previewFailureCases) {
        const graceful = await readBundleCardPreview(
          tc.fixture.root,
          tc.fixture,
        );
        expect(graceful).toMatchObject({
          source: "manifest-fallback",
          title: "Base Title",
          description: "Base Desc",
          layout: "compact",
          thumbnail: null,
          degradedReason: tc.reason,
        });
        await expect(
          readBundleCardPreview(tc.fixture.root, {
            ...tc.fixture,
            mode: "strict",
          }),
        ).rejects.toMatchObject({ code: tc.strictCode });
      }

      const thumbFailureCases = [
        {
          fixture: await buildBundleFixture(base, {
            ".bundle-preview.yaml": text(
              "title: Custom Title\ndescription: Custom Desc\nlayout: large\nthumbnail:\n  path: ../escape.png\n",
            ),
          }),
          reason: "THUMBNAIL_PATH_INVALID" as const,
          strictCode: "PATH_INVALID" as const,
        },
        {
          fixture: await buildBundleFixture(base, {
            ".bundle-preview.yaml": text(
              "title: Custom Title\ndescription: Custom Desc\nlayout: large\nthumbnail:\n  path: preview/missing.png\n",
            ),
          }),
          reason: "THUMBNAIL_MISSING" as const,
          strictCode: "REFERENCE_INVALID" as const,
        },
        {
          fixture: thumbIsDir,
          reason: "THUMBNAIL_MISSING" as const,
          strictCode: "REFERENCE_INVALID" as const,
        },
        {
          fixture: await buildBundleFixture(base, {
            ".bundle-preview.yaml": text(
              "title: Custom Title\ndescription: Custom Desc\nlayout: large\nthumbnail:\n  path: preview/empty.png\n",
            ),
            "preview/empty.png": new Uint8Array(0),
          }),
          reason: "THUMBNAIL_EMPTY" as const,
          strictCode: "CONTENT_INVALID" as const,
        },
        {
          fixture: await buildBundleFixture(base, {
            ".bundle-preview.yaml": text(
              "title: Custom Title\ndescription: Custom Desc\nlayout: large\nthumbnail:\n  path: preview/big.png\n",
            ),
            "preview/big.png": paddedPng(524_289),
          }),
          reason: "THUMBNAIL_TOO_LARGE" as const,
          strictCode: "LIMIT_EXCEEDED" as const,
        },
        {
          fixture: await buildBundleFixture(base, {
            ".bundle-preview.yaml": text(
              "title: Custom Title\ndescription: Custom Desc\nlayout: large\nthumbnail:\n  path: preview/icon.svg\n",
            ),
            "preview/icon.svg": text("<svg/>"),
          }),
          reason: "THUMBNAIL_MIME_UNSUPPORTED" as const,
          strictCode: "CONTENT_INVALID" as const,
        },
        {
          fixture: await buildBundleFixture(base, {
            ".bundle-preview.yaml": text(
              "title: Custom Title\ndescription: Custom Desc\nlayout: large\nthumbnail:\n  path: preview/cover.png\n",
            ),
            "preview/cover.png": text("<html>not a png</html>"),
          }),
          reason: "THUMBNAIL_MAGIC_MISMATCH" as const,
          strictCode: "CONTENT_INVALID" as const,
        },
        {
          fixture: thumbUnavailable,
          reason: "THUMBNAIL_UNAVAILABLE" as const,
          strictCode: "CONTENT_UNAVAILABLE" as const,
        },
      ];

      for (const tc of thumbFailureCases) {
        const graceful = await readBundleCardPreview(
          tc.fixture.root,
          tc.fixture,
        );
        expect(graceful).toMatchObject({
          source: "preview-file",
          title: "Custom Title",
          description: "Custom Desc",
          layout: "compact",
          thumbnail: null,
          degradedReason: tc.reason,
        });
        await expect(
          readBundleCardPreview(tc.fixture.root, {
            ...tc.fixture,
            mode: "strict",
          }),
        ).rejects.toMatchObject({ code: tc.strictCode });
      }
    });

    it("TC-C12: deduplicates 64-item batch with bounded concurrency, order preservation, and fault isolation", async () => {
      const blocks = new Map<string, Uint8Array>();
      const addBlocks = (source: Map<string, Uint8Array>) => {
        for (const [k, v] of source) blocks.set(k, v);
      };

      const previewedRoots: CID[] = [];
      const formats = [
        { ext: "png", bytes: VALID_PNG },
        { ext: "jpg", bytes: VALID_JPEG },
        { ext: "webp", bytes: VALID_WEBP },
        { ext: "avif", bytes: VALID_AVIF },
      ] as const;

      for (let i = 0; i < 30; i++) {
        const fmt = formats[i % formats.length]!;
        const f = await buildBundleFixture(
          {
            title: `Previewed ${String(i)}`,
            entry: "note.json",
            type: ".bundle-type.yaml",
            preview: ".bundle-preview.yaml",
          },
          {
            ".bundle-preview.yaml": text(
              `title: Card ${String(i)}\nthumbnail:\n  path: preview/img.${fmt.ext}\n`,
            ),
            [`preview/img.${fmt.ext}`]: fmt.bytes,
          },
          { entryBytes: json({ body: `entry-${String(i)}` }) },
        );
        addBlocks(f.blocks);
        previewedRoots.push(f.root);
      }

      const legacyRoots: CID[] = [];
      for (let i = 0; i < 20; i++) {
        const f = await buildBundleFixture(
          {
            title: `Legacy ${String(i)}`,
            entry: "note.json",
            type: ".bundle-type.yaml",
          },
          {},
          { entryBytes: json({ body: `legacy-${String(i)}` }) },
        );
        addBlocks(f.blocks);
        legacyRoots.push(f.root);
      }

      const degradedRoots: CID[] = [];
      for (let i = 0; i < 2; i++) {
        const f = await buildBundleFixture(
          {
            title: `Degraded ${String(i)}`,
            entry: "note.json",
            type: ".bundle-type.yaml",
            preview: ".bundle-preview.yaml",
          },
          {
            ".bundle-preview.yaml": text(
              `title: Degraded Card ${String(i)}\nthumbnail:\n  path: preview/bad.png\n`,
            ),
            "preview/bad.png": text("not a png"),
          },
        );
        addBlocks(f.blocks);
        degradedRoots.push(f.root);
      }

      // 2 broken CIDs: missing root block + non-directory DAG-CBOR block
      const missingRootCid = CID.createV1(
        dagPb.code,
        await sha256.digest(text("missing-root-bytes")),
      );
      const nonDirBytes = dagCbor.encode({ hello: "world" });
      const nonDirCid = CID.createV1(
        dagCbor.code,
        await sha256.digest(nonDirBytes),
      );
      blocks.set(nonDirCid.toString(), nonDirBytes);

      // 10 duplicates (including CIDv0 variant of a CIDv1 dag-pb root!)
      const cidV0Dup = previewedRoots[0]!.toV0();
      const duplicates: CID[] = [
        cidV0Dup,
        previewedRoots[1]!,
        previewedRoots[2]!,
        previewedRoots[3]!,
        previewedRoots[4]!,
        legacyRoots[0]!,
        legacyRoots[1]!,
        legacyRoots[2]!,
        legacyRoots[3]!,
        legacyRoots[4]!,
      ];

      const rootCids: CID[] = [
        ...previewedRoots,
        ...legacyRoots,
        ...duplicates,
        ...degradedRoots,
        missingRootCid,
        nonDirCid,
      ];
      expect(rootCids).toHaveLength(64);

      const rootKeySet = new Set(rootCids.map((c) => c.toV1().toString()));
      const runBatch = async (concurrency?: number) => {
        let inFlight = 0;
        let maxInFlight = 0;
        const rootReadCount = new Map<string, number>();
        const resolveCid = async (
          cid: CID,
          options: { signal?: AbortSignal } = {},
        ) => {
          options.signal?.throwIfAborted();
          const key = cid.toV1().toString();
          if (rootKeySet.has(key)) {
            rootReadCount.set(key, (rootReadCount.get(key) ?? 0) + 1);
          }
          inFlight++;
          if (inFlight > maxInFlight) maxInFlight = inFlight;
          await new Promise((resolve) => setTimeout(resolve, 2));
          inFlight--;
          const bytes = blocks.get(key);
          if (!bytes) throw new Error(`Missing block ${key}`);
          return bytes;
        };
        const items = await readBundleCardPreviews(rootCids, {
          resolveCid,
          ...(concurrency === undefined ? {} : { concurrency }),
        });
        return { items, maxInFlight, rootReadCount };
      };

      const defaultRun = await runBatch();
      expect(defaultRun.items).toHaveLength(64);
      expect(defaultRun.maxInFlight).toBeLessThanOrEqual(8);
      expect(defaultRun.maxInFlight).toBeGreaterThan(1);

      // Verify exact order preservation & deduplication
      for (let i = 0; i < 30; i++) {
        const item = defaultRun.items[i]!;
        expect(item.ok).toBe(true);
        if (item.ok) {
          expect(item.cid).toBe(previewedRoots[i]!.toV1().toString());
          expect(item.preview.title).toBe(`Card ${String(i)}`);
          expect(item.preview.degradedReason).toBeNull();
        }
      }
      // CIDv0 duplicate matches index 0 and only fetched root once
      expect(defaultRun.items[50]).toEqual(defaultRun.items[0]);
      expect(
        defaultRun.rootReadCount.get(previewedRoots[0]!.toV1().toString()),
      ).toBe(1);
      expect(
        defaultRun.rootReadCount.get(legacyRoots[0]!.toV1().toString()),
      ).toBe(1);

      // 2 degraded items succeed gracefully
      for (const idx of [60, 61]) {
        const item = defaultRun.items[idx]!;
        expect(item.ok).toBe(true);
        if (item.ok) {
          expect(item.preview.degradedReason).toBe("THUMBNAIL_MAGIC_MISMATCH");
        }
      }

      // 2 broken CIDs fail isolated without aborting batch
      const brokenMissing = defaultRun.items[62]!;
      expect(brokenMissing.ok).toBe(false);
      if (!brokenMissing.ok) {
        expect(brokenMissing.error.code).toBe("CONTENT_UNAVAILABLE");
      }
      const brokenNonDir = defaultRun.items[63]!;
      expect(brokenNonDir.ok).toBe(false);
      if (!brokenNonDir.ok) {
        expect(brokenNonDir.error.code).toBe("CONTENT_INVALID");
      }

      // Explicit concurrency: 4
      const limitedRun = await runBatch(4);
      expect(limitedRun.maxInFlight).toBeLessThanOrEqual(4);

      // Empty input
      expect(
        await readBundleCardPreviews([], {
          resolveCid: () => Promise.reject(new Error("unused")),
        }),
      ).toEqual([]);

      // Invalid batch options
      for (const badConcurrency of [0, -1, 1.5, 33]) {
        await expect(
          readBundleCardPreviews([], {
            resolveCid: () => Promise.reject(new Error("unused")),
            concurrency: badConcurrency,
          }),
        ).rejects.toMatchObject({ code: "OPTIONS_INVALID" });
      }
      await expect(
        readBundleCardPreviews([], {
          resolveCid: null as unknown as (cid: CID) => Promise<Uint8Array>,
        }),
      ).rejects.toMatchObject({ code: "OPTIONS_INVALID" });
      await expect(
        readBundleCardPreviews([], {
          resolveCid: () => Promise.reject(new Error("unused")),
          mode: "invalid" as "graceful",
        }),
      ).rejects.toMatchObject({ code: "OPTIONS_INVALID" });
    });

    it("TC-C13: openBundle/validateContentBundle enforce strict preview checks while shallow:true skips preview/thumbnail", async () => {
      // Sample 1: valid previewed bundle with custom manifest.preview path
      const valid = await buildBundleFixture(
        {
          title: "Valid",
          entry: "note.json",
          type: ".bundle-type.yaml",
          preview: "meta/card.yaml",
        },
        {
          "meta/card.yaml": text(
            "title: Custom Card\ndescription: Desc\nlayout: large\nthumbnail:\n  path: assets/thumb.png\n  alt: Thumb\n  width: 640\n  height: 360\n",
          ),
          "assets/thumb.png": VALID_PNG,
        },
        { schema: DEFAULT_TYPE_SCHEMA },
      );
      const opened = await openBundle(valid.root, valid);
      expect(opened.manifest.preview).toBe("meta/card.yaml");
      expect(opened.preview).toEqual({
        title: "Custom Card",
        description: "Desc",
        layout: "large",
        thumbnail: {
          path: "assets/thumb.png",
          alt: "Thumb",
          width: 640,
          height: 360,
        },
      });
      const validated = await validateContentBundle(
        valid.root,
        opened.schema,
        valid,
      );
      expect(validated.preview).toEqual(opened.preview);

      // Sample 2: legacy bundle without preview -> preview === null
      const legacy = await buildBundleFixture(
        {
          title: "Legacy",
          entry: "note.json",
          type: ".bundle-type.yaml",
        },
        {},
        { schema: DEFAULT_TYPE_SCHEMA },
      );
      expect((await openBundle(legacy.root, legacy)).preview).toBeNull();

      // Sample 3: illegal SVG thumbnail -> fail-closed in openBundle & validateContentBundle
      const badThumb = await buildBundleFixture(
        {
          title: "Bad",
          entry: "note.json",
          type: ".bundle-type.yaml",
          preview: ".bundle-preview.yaml",
        },
        {
          ".bundle-preview.yaml": text("thumbnail:\n  path: assets/icon.svg\n"),
          "assets/icon.svg": text("<svg><script>alert(1)</script></svg>"),
        },
        { schema: DEFAULT_TYPE_SCHEMA },
      );
      const expectedSchema = await encodeSchema({
        contentType: "application/json",
        schema: DEFAULT_TYPE_SCHEMA,
      });
      await expect(openBundle(badThumb.root, badThumb)).rejects.toMatchObject({
        code: "CONTENT_INVALID",
      });
      await expect(
        validateContentBundle(badThumb.root, expectedSchema, badThumb),
      ).rejects.toMatchObject({ code: "CONTENT_INVALID" });

      // Missing preview file & missing thumbnail file fail with REFERENCE_INVALID
      const missingPreview = await buildBundleFixture({
        title: "Missing Preview",
        entry: "note.json",
        type: ".bundle-type.yaml",
        preview: ".bundle-preview.yaml",
      });
      await expect(
        openBundle(missingPreview.root, missingPreview),
      ).rejects.toMatchObject({ code: "REFERENCE_INVALID" });

      const missingThumb = await buildBundleFixture(
        {
          title: "Missing Thumb",
          entry: "note.json",
          type: ".bundle-type.yaml",
          preview: ".bundle-preview.yaml",
        },
        {
          ".bundle-preview.yaml": text("thumbnail:\n  path: assets/none.png\n"),
        },
      );
      await expect(
        openBundle(missingThumb.root, missingThumb),
      ).rejects.toMatchObject({ code: "REFERENCE_INVALID" });

      // Sample 4: shallow: true does NOT fetch missing preview or thumbnail blocks
      const missingBlocks = await buildBundleFixture(
        {
          title: "Shallow",
          entry: "note.json",
          type: ".bundle-type.yaml",
          preview: "meta/card.yaml",
        },
        {
          "meta/card.yaml": text("thumbnail:\n  path: assets/thumb.png\n"),
          "assets/thumb.png": VALID_PNG,
        },
        { schema: DEFAULT_TYPE_SCHEMA },
      );
      const thumbCid = missingBlocks.fileCids
        .get("assets/thumb.png")!
        .toString();
      const previewCid = missingBlocks.fileCids
        .get("meta/card.yaml")!
        .toString();
      missingBlocks.blocks.delete(thumbCid);
      missingBlocks.blocks.delete(previewCid);
      missingBlocks.calls.length = 0;

      const shallowBundle = await openBundle(missingBlocks.root, {
        ...missingBlocks,
        shallow: true,
      });
      expect(shallowBundle.preview).toBeNull();
      expect(missingBlocks.calls).not.toContain(thumbCid);
      expect(missingBlocks.calls).not.toContain(previewCid);
    });

    it("handles abort signals, invalid options, non-directory roots, and readBundleThumbnail edge cases", async () => {
      const f = await buildBundleFixture(
        {
          title: "Abortable",
          entry: "note.json",
          type: ".bundle-type.yaml",
          preview: ".bundle-preview.yaml",
        },
        {
          ".bundle-preview.yaml": text("title: No Thumb\n"),
        },
      );

      // readBundleThumbnail rejects when preview has no thumbnail
      await expect(readBundleThumbnail(f.root, f)).rejects.toMatchObject({
        code: "REFERENCE_INVALID",
      });

      // Invalid options in readBundleCardPreview / readBundleThumbnail
      await expect(
        readBundleCardPreview(f.root, {
          resolveCid: f.resolveCid,
          mode: "bad" as "graceful",
        }),
      ).rejects.toMatchObject({ code: "OPTIONS_INVALID" });
      await expect(
        readBundleCardPreview(f.root, {
          resolveCid: null as unknown as typeof f.resolveCid,
        }),
      ).rejects.toMatchObject({ code: "OPTIONS_INVALID" });

      // Non-directory dag-pb file root
      const fileRootCid = f.fileCids.get("note.json")!;
      await expect(readBundleCardPreview(fileRootCid, f)).rejects.toMatchObject(
        { code: "CONTENT_INVALID" },
      );

      // Pre-aborted signal ALWAYS throws ABORTED even in graceful mode
      const controller = new AbortController();
      controller.abort(new Error("user cancelled"));
      await expect(
        readBundleCardPreview(f.root, { ...f, signal: controller.signal }),
      ).rejects.toMatchObject({ code: "ABORTED" });
      await expect(
        readBundleThumbnail(f.root, { ...f, signal: controller.signal }),
      ).rejects.toMatchObject({ code: "ABORTED" });

      // Aborting mid-read on preview file is never swallowed by graceful mode
      const midAbort = new AbortController();
      const previewCidStr = f.fileCids.get(".bundle-preview.yaml")!.toString();
      await expect(
        readBundleCardPreview(f.root, {
          signal: midAbort.signal,
          resolveCid: (cid, opts) => {
            if (cid.toString() === previewCidStr) {
              midAbort.abort(new Error("mid-preview abort"));
            }
            return f.resolveCid(cid, opts);
          },
        }),
      ).rejects.toMatchObject({ code: "ABORTED" });

      // Parsing byte budget exhaustion on preview degrades to PREVIEW_MANIFEST_TOO_LARGE
      const tightBudget = await buildBundleFixture(
        {
          title: "Tight",
          entry: "note.json",
          type: ".bundle-type.yaml",
          preview: ".bundle-preview.yaml",
        },
        {
          ".bundle-preview.yaml": text("title: Tight Card\n"),
        },
      );
      const tightCard = await readBundleCardPreview(tightBudget.root, {
        ...tightBudget,
        limits: {
          parsingBytes:
            tightBudget.blocks.get(
              tightBudget.fileCids.get(".bundle.yaml")!.toString(),
            )!.byteLength +
            tightBudget.blocks.get(
              tightBudget.fileCids.get(".bundle-type.yaml")!.toString(),
            )!.byteLength +
            1,
        },
      });
      expect(tightCard.degradedReason).toBe("PREVIEW_MANIFEST_TOO_LARGE");

      // Non-Uint8Array passed to detectSafeThumbnailMime
      expect(() =>
        detectSafeThumbnailMime(null as unknown as Uint8Array, "a.png"),
      ).toThrow(expect.objectContaining({ code: "CONTENT_INVALID" }));
    });
  },
);
