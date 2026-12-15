import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
  bundleLimits,
  encodeSchema,
  parseBundlePreview,
  type BundleManifest,
  type BundlePreviewMetadata,
  type BundleType,
} from "@ipab/bundle";
import {
  createCardPreviewPatch,
  createOpenSession,
  defineEditor,
  isOpenSavePatch,
  type BundleCodec,
  type OpenFilePatch,
  type OpenSavePatch,
  type OpenStorage,
} from "../src/index.js";

const VALID_PNG_A = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x52,
]);
const VALID_PNG_B = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49,
  0x48, 0x44, 0x53,
]);
const VALID_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const VALID_WEBP = new Uint8Array([
  0x52, 0x49, 0x46, 0x46, 0x1a, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50, 0x56,
  0x50, 0x38, 0x20,
]);
const VALID_AVIF = new Uint8Array([
  0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x66, 0x00,
  0x00, 0x00, 0x00, 0x6d, 0x69, 0x66, 0x31,
]);
const ANIMATED_AVIS = new Uint8Array([
  0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x61, 0x76, 0x69, 0x73, 0x00,
  0x00, 0x00, 0x00, 0x61, 0x76, 0x69, 0x66,
]);

const INITIAL_CID =
  "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";

const noteModelSchema = z.object({ text: z.string() }).strict();
type NoteModel = z.infer<typeof noteModelSchema>;

const noteType: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: ["text"],
    properties: { text: { type: "string" } },
    additionalProperties: false,
  },
};

const encodeJson = (value: unknown) =>
  new TextEncoder().encode(JSON.stringify(value));
const encodeUtf8 = (value: string) => new TextEncoder().encode(value);

interface StoredBundle {
  readonly manifest: BundleManifest;
  readonly files: ReadonlyMap<string, Uint8Array>;
}

async function createBundleSessionFixture(options: {
  readonly initialManifest: BundleManifest;
  readonly initialFiles: Readonly<Record<string, Uint8Array>>;
  readonly saveCodec: NonNullable<
    BundleCodec<NoteModel, OpenFilePatch | OpenSavePatch>["save"]
  >;
}) {
  const typeCid = (await encodeSchema(noteType)).cid.toString();
  const codec: BundleCodec<NoteModel, OpenFilePatch | OpenSavePatch> = {
    type: noteType,
    async load(bundle, ctx) {
      const reader = (
        await bundle.readFile(bundle.manifest.entry, ctx)
      ).getReader();
      try {
        const chunk = await reader.read();
        if (chunk.done) throw new Error("Missing entry");
        return JSON.parse(new TextDecoder().decode(chunk.value)) as NoteModel;
      } finally {
        reader.releaseLock();
      }
    },
    save: options.saveCodec,
  };

  const editor = defineEditor({
    name: "note-editor",
    version: "1.0.0",
    model: noteModelSchema,
    codecs: [codec],
    operators: {
      set_text: {
        description: "Set note text",
        input: z.object({ text: z.string() }).strict(),
        apply: (_prev, input) => ({ model: { text: input.text } }),
      },
    },
  });

  const store = new Map<string, StoredBundle>([
    [
      INITIAL_CID,
      {
        manifest: options.initialManifest,
        files: new Map(Object.entries(options.initialFiles)),
      },
    ],
  ]);

  let seq = 0;
  const saveSpy = vi.fn<OpenStorage["save"]>(
    ({ baseCid, files, previewPath }) => {
      const base = store.get(baseCid);
      if (!base) {
        return Promise.reject(new Error(`Missing base bundle: ${baseCid}`));
      }
      const nextFiles = new Map(base.files);
      for (const [path, bytes] of Object.entries(files)) {
        nextFiles.set(path, new Uint8Array(bytes));
      }
      const nextManifest: BundleManifest =
        previewPath !== undefined
          ? { ...base.manifest, preview: previewPath }
          : { ...base.manifest };
      if (previewPath !== undefined) {
        nextFiles.set(
          ".bundle.yaml",
          encodeUtf8(
            [
              `title: ${JSON.stringify(nextManifest.title)}`,
              `description: ${JSON.stringify(nextManifest.description)}`,
              `entry: ${JSON.stringify(nextManifest.entry)}`,
              `type: ${JSON.stringify(nextManifest.type)}`,
              `preview: ${JSON.stringify(previewPath)}`,
              "",
            ].join("\n"),
          ),
        );
      }
      const nextCid = `bafy-derived-${String(++seq)}`;
      store.set(nextCid, { manifest: nextManifest, files: nextFiles });
      return Promise.resolve(nextCid);
    },
  );

  const storage: OpenStorage = {
    open(bundleCid) {
      const stored = store.get(bundleCid);
      if (!stored) {
        return Promise.reject(new Error(`Missing bundle: ${bundleCid}`));
      }
      return Promise.resolve({
        cid: bundleCid,
        typeCid,
        type: noteType,
        manifest: stored.manifest,
        files: [...stored.files.keys()].sort(),
        readFile(path) {
          const bytes = stored.files.get(path);
          if (!bytes) {
            return Promise.reject(new Error(`Missing file: ${path}`));
          }
          return Promise.resolve(ReadableStream.from([new Uint8Array(bytes)]));
        },
      });
    },
    save: saveSpy,
    submit: vi.fn(async () => {}),
  };

  const session = await createOpenSession({
    editor,
    bundleCid: INITIAL_CID,
    storage,
  });

  return { session, storage, saveSpy, store, typeCid };
}

describe("createCardPreviewPatch", { tags: ["unit"] }, () => {
  it("serializes full preview metadata and copies valid PNG/JPEG/WebP/AVIF thumbnail bytes", () => {
    const cases: readonly [string, Uint8Array][] = [
      ["preview/cover.png", VALID_PNG_A],
      ["preview/cover.jpg", VALID_JPEG],
      ["preview/cover.webp", VALID_WEBP],
      ["preview/cover.avif", VALID_AVIF],
    ];

    for (const [thumbPath, rawBytes] of cases) {
      const mutableBytes = new Uint8Array(rawBytes);
      const preview: BundlePreviewMetadata = {
        title: 'Q2 "Plan": #1\nLine 2',
        description: "覆盖 M4 交付物 \u007f\u0085\u2028\u2029",
        layout: "large",
        thumbnail: {
          path: thumbPath,
          alt: "Milestone cover",
          width: 1200,
          height: 630,
        },
      };
      const patch = createCardPreviewPatch({
        previewPath: ".bundle-preview.yaml",
        preview,
        thumbnailBytes: mutableBytes,
      });
      mutableBytes[0] = 0x00;

      expect(Object.keys(patch).sort()).toEqual(
        [".bundle-preview.yaml", thumbPath].sort(),
      );
      const yamlBytes = patch[".bundle-preview.yaml"]!;
      const yamlText = new TextDecoder().decode(yamlBytes);
      expect(yamlText.endsWith("\n")).toBe(true);
      expect(yamlText).not.toContain("\r\n");
      expect(parseBundlePreview(yamlBytes)).toEqual(preview);
      expect(patch[thumbPath]).toEqual(rawBytes);
    }
  });

  it("supports manifest-only patches, null thumbnail dimensions, and empty preview metadata", () => {
    const withNullDims: BundlePreviewMetadata = {
      title: "Compact Card",
      layout: "compact",
      thumbnail: {
        path: "preview/cover.png",
        alt: "",
        width: null,
        height: null,
      },
    };
    const patch1 = createCardPreviewPatch({
      previewPath: "meta/card.yaml",
      preview: withNullDims,
    });
    expect(Object.keys(patch1)).toEqual(["meta/card.yaml"]);
    expect(parseBundlePreview(patch1["meta/card.yaml"]!)).toEqual(withNullDims);

    const patch2 = createCardPreviewPatch({
      previewPath: "meta/empty.yaml",
      preview: {},
    });
    expect(new TextDecoder().decode(patch2["meta/empty.yaml"])).toBe("{}\n");
    expect(parseBundlePreview(patch2["meta/empty.yaml"]!)).toEqual({});
  });

  it("enforces explicit previewPath and rejects reserved/unsafe paths", () => {
    expect(() =>
      createCardPreviewPatch(
        null as unknown as Parameters<typeof createCardPreviewPatch>[0],
      ),
    ).toThrow("plain object");

    for (const badPath of [
      "",
      "   ",
      undefined as unknown as string,
      "../escape.yaml",
      "/abs.yaml",
      "a//b.yaml",
      ".bundle.yaml",
      ".BUNDLE.YAML",
      ".bundle.yaml/child.yaml",
      ".bundle-ignore",
      ".bundle-ignore/child.yaml",
    ]) {
      expect(() =>
        createCardPreviewPatch({
          previewPath: badPath,
          preview: { title: "Bad" },
        }),
      ).toThrow();
    }
  });

  it("rejects invalid preview structures, unsafe/conflicting thumbnail paths, and invalid thumbnail bytes", () => {
    // Invalid preview fields & mismatched dimensions
    expect(() =>
      createCardPreviewPatch({
        previewPath: ".bundle-preview.yaml",
        preview: {
          title: "   ",
        },
      }),
    ).toThrow();
    expect(() =>
      createCardPreviewPatch({
        previewPath: ".bundle-preview.yaml",
        preview: {
          thumbnail: {
            path: "preview/cover.png",
            alt: "",
            width: 100,
            height: null,
          },
        },
      }),
    ).toThrow();
    expect(() =>
      createCardPreviewPatch({
        previewPath: ".bundle-preview.yaml",
        preview: {
          thumbnail: {
            path: "preview/cover.png",
            alt: "",
            width: null,
            height: 100,
          },
        },
      }),
    ).toThrow();
    expect(() =>
      createCardPreviewPatch({
        previewPath: ".bundle-preview.yaml",
        preview: {
          thumbnail: {
            path: "preview/cover.png",
            alt: "",
            width: null,
            height: null,
            extra: true,
          } as unknown as NonNullable<BundlePreviewMetadata["thumbnail"]>,
        },
      }),
    ).toThrow();

    // Unsafe thumbnail path (hidden dot segment) or conflict with previewPath
    expect(() =>
      createCardPreviewPatch({
        previewPath: "meta/card.yaml",
        preview: {
          thumbnail: {
            path: "assets/.hidden.png",
            alt: "",
            width: null,
            height: null,
          },
        },
      }),
    ).toThrow();
    expect(() =>
      createCardPreviewPatch({
        previewPath: "preview/cover.png",
        preview: {
          thumbnail: {
            path: "preview/cover.png",
            alt: "",
            width: null,
            height: null,
          },
        },
      }),
    ).toThrow("conflicts with previewPath");
    expect(() =>
      createCardPreviewPatch({
        previewPath: "preview",
        preview: {
          thumbnail: {
            path: "preview/cover.png",
            alt: "",
            width: null,
            height: null,
          },
        },
      }),
    ).toThrow("conflicts with previewPath");

    // thumbnailBytes without preview.thumbnail
    expect(() =>
      createCardPreviewPatch({
        previewPath: ".bundle-preview.yaml",
        preview: { title: "No thumb" },
        thumbnailBytes: VALID_PNG_A,
      }),
    ).toThrow("preview.thumbnail");

    // Non-Uint8Array, empty, oversized (>512 KiB), SVG, disguised magic, animated avis
    const thumbPreview: BundlePreviewMetadata = {
      thumbnail: {
        path: "preview/cover.png",
        alt: "Cover",
        width: null,
        height: null,
      },
    };
    expect(() =>
      createCardPreviewPatch({
        previewPath: ".bundle-preview.yaml",
        preview: thumbPreview,
        thumbnailBytes: "not-bytes" as unknown as Uint8Array,
      }),
    ).toThrow("Uint8Array");
    expect(() =>
      createCardPreviewPatch({
        previewPath: ".bundle-preview.yaml",
        preview: thumbPreview,
        thumbnailBytes: new Uint8Array(0),
      }),
    ).toThrow("empty");

    const oversizedPng = new Uint8Array(bundleLimits.previewThumbnailBytes + 1);
    oversizedPng.set(VALID_PNG_A, 0);
    expect(() =>
      createCardPreviewPatch({
        previewPath: ".bundle-preview.yaml",
        preview: thumbPreview,
        thumbnailBytes: oversizedPng,
      }),
    ).toThrow("maximum size");

    expect(() =>
      createCardPreviewPatch({
        previewPath: ".bundle-preview.yaml",
        preview: {
          thumbnail: {
            path: "preview/icon.svg",
            alt: "",
            width: null,
            height: null,
          },
        },
        thumbnailBytes: encodeUtf8(
          '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
        ),
      }),
    ).toThrow();

    expect(() =>
      createCardPreviewPatch({
        previewPath: ".bundle-preview.yaml",
        preview: thumbPreview,
        thumbnailBytes: encodeUtf8("<html><script>alert(1)</script></html>"),
      }),
    ).toThrow();

    expect(() =>
      createCardPreviewPatch({
        previewPath: ".bundle-preview.yaml",
        preview: {
          thumbnail: {
            path: "preview/anim.avif",
            alt: "",
            width: null,
            height: null,
          },
        },
        thumbnailBytes: ANIMATED_AVIS,
      }),
    ).toThrow();
  });
});

describe("isOpenSavePatch", { tags: ["unit"] }, () => {
  it("distinguishes OpenSavePatch from OpenFilePatch unambiguously", () => {
    expect(isOpenSavePatch({ "note.json": VALID_PNG_A })).toBe(false);
    expect(isOpenSavePatch({ files: VALID_PNG_A })).toBe(false);
    expect(isOpenSavePatch({})).toBe(false);
    expect(isOpenSavePatch(null)).toBe(false);
    expect(isOpenSavePatch([])).toBe(false);
    expect(isOpenSavePatch({ files: null })).toBe(false);
    expect(isOpenSavePatch({ files: [] })).toBe(false);
    expect(isOpenSavePatch({ files: { a: "not-bytes" } })).toBe(false);
    expect(isOpenSavePatch({ files: {}, previewPath: 123 })).toBe(false);
    expect(isOpenSavePatch({ files: {}, extra: "bad" })).toBe(false);

    expect(isOpenSavePatch({ files: {} })).toBe(true);
    expect(isOpenSavePatch({ files: { "note.json": VALID_PNG_A } })).toBe(true);
    expect(
      isOpenSavePatch({
        files: { ".bundle-preview.yaml": encodeUtf8("{}\n") },
        previewPath: ".bundle-preview.yaml",
      }),
    ).toBe(true);
    expect(
      isOpenSavePatch({
        files: { "note.json": VALID_PNG_A },
        previewPath: undefined,
      }),
    ).toBe(true);
  });
});

describe(
  "TC-C16 & TC-C17: OpenSession.save card preview preservation and dual-scenario updates",
  { tags: ["unit"] },
  () => {
    it("TC-C16: unadapted App preserves existing manifest.preview, preview file, and thumbnail byte-for-byte", async () => {
      const initialPreviewPatch = createCardPreviewPatch({
        previewPath: "meta/card.yaml",
        preview: {
          title: "Saved Card",
          thumbnail: {
            path: "preview/cover.png",
            alt: "原始封面",
            width: null,
            height: null,
          },
        },
        thumbnailBytes: VALID_PNG_A,
      });
      const initialBundleYaml = encodeUtf8(
        'title: Note\ndescription: ""\nentry: note.json\ntype: type.json\npreview: meta/card.yaml\n',
      );

      const fix = await createBundleSessionFixture({
        initialManifest: {
          title: "Note",
          description: "",
          entry: "note.json",
          type: "type.json",
          preview: "meta/card.yaml",
        },
        initialFiles: {
          ".bundle.yaml": initialBundleYaml,
          "type.json": encodeJson(noteType),
          "note.json": encodeJson({ text: "v1" }),
          ...initialPreviewPatch,
        },
        saveCodec: (model, { bundle }) => ({
          [bundle.manifest.entry]: encodeJson(model),
        }),
      });

      await fix.session.apply("set_text", { text: "v2" });
      const saved = await fix.session.save();
      expect(saved.status).toBe("saved");
      if (saved.status !== "saved") throw new Error("expected saved");
      expect(saved.bundleCid).not.toBe(INITIAL_CID);

      // No previewPath option sent for unadapted codec
      expect(fix.saveSpy).toHaveBeenCalledTimes(1);
      expect(fix.saveSpy.mock.calls[0]?.[0]).not.toHaveProperty("previewPath");

      const derived = fix.store.get(saved.bundleCid)!;
      expect(derived.manifest.preview).toBe("meta/card.yaml");
      expect(derived.files.get(".bundle.yaml")).toEqual(initialBundleYaml);
      expect(derived.files.get("meta/card.yaml")).toEqual(
        initialPreviewPatch["meta/card.yaml"],
      );
      expect(derived.files.get("preview/cover.png")).toEqual(VALID_PNG_A);
      expect(
        JSON.parse(new TextDecoder().decode(derived.files.get("note.json"))),
      ).toEqual({ text: "v2" });
      expect(parseBundlePreview(derived.files.get("meta/card.yaml")!)).toEqual({
        title: "Saved Card",
        thumbnail: {
          path: "preview/cover.png",
          alt: "原始封面",
          width: null,
          height: null,
        },
      });
    });

    it("TC-C17 Scenario A: updates existing manifest.preview and thumbnail in place without modifying .bundle.yaml", async () => {
      const initialPreviewPatch = createCardPreviewPatch({
        previewPath: "meta/card.yaml",
        preview: {
          title: "Old Card",
          thumbnail: {
            path: "preview/cover.png",
            alt: "Old",
            width: null,
            height: null,
          },
        },
        thumbnailBytes: VALID_PNG_A,
      });
      const initialBundleYaml = encodeUtf8(
        'title: Note\ndescription: ""\nentry: note.json\ntype: type.json\npreview: meta/card.yaml\n',
      );

      const fix = await createBundleSessionFixture({
        initialManifest: {
          title: "Note",
          description: "",
          entry: "note.json",
          type: "type.json",
          preview: "meta/card.yaml",
        },
        initialFiles: {
          ".bundle.yaml": initialBundleYaml,
          "type.json": encodeJson(noteType),
          "note.json": encodeJson({ text: "v1" }),
          ...initialPreviewPatch,
        },
        saveCodec: (model, { bundle }) => ({
          [bundle.manifest.entry]: encodeJson(model),
          ...createCardPreviewPatch({
            previewPath: bundle.manifest.preview!,
            preview: {
              title: `Updated: ${model.text}`,
              layout: "large",
              thumbnail: {
                path: "preview/cover.png",
                alt: "New",
                width: 640,
                height: 360,
              },
            },
            thumbnailBytes: VALID_PNG_B,
          }),
        }),
      });

      await fix.session.apply("set_text", { text: "v2" });
      const saved = await fix.session.save();
      expect(saved.status).toBe("saved");
      if (saved.status !== "saved") throw new Error("expected saved");
      expect(fix.saveSpy.mock.calls[0]?.[0]).not.toHaveProperty("previewPath");

      const derived = fix.store.get(saved.bundleCid)!;
      expect(derived.files.get(".bundle.yaml")).toEqual(initialBundleYaml);
      expect(derived.files.get("preview/cover.png")).toEqual(VALID_PNG_B);
      expect(parseBundlePreview(derived.files.get("meta/card.yaml")!)).toEqual({
        title: "Updated: v2",
        layout: "large",
        thumbnail: {
          path: "preview/cover.png",
          alt: "New",
          width: 640,
          height: 360,
        },
      });
    });

    it("TC-C17 Scenario B: attaches previewPath for first time via OpenSavePatch while preserving manifest fields", async () => {
      const fix = await createBundleSessionFixture({
        initialManifest: {
          title: "Legacy Note",
          description: "No preview yet",
          entry: "note.json",
          type: "type.json",
        },
        initialFiles: {
          ".bundle.yaml": encodeUtf8(
            "title: Legacy Note\ndescription: No preview yet\nentry: note.json\ntype: type.json\n",
          ),
          "type.json": encodeJson(noteType),
          "note.json": encodeJson({ text: "v1" }),
        },
        saveCodec: (model, { bundle }): OpenSavePatch => ({
          files: {
            [bundle.manifest.entry]: encodeJson(model),
            ...createCardPreviewPatch({
              previewPath: ".bundle-preview.yaml",
              preview: {
                title: `Card for ${model.text}`,
                description: "First preview",
                layout: "large",
                thumbnail: {
                  path: "preview/cover.webp",
                  alt: "WebP cover",
                  width: 800,
                  height: 450,
                },
              },
              thumbnailBytes: VALID_WEBP,
            }),
          },
          previewPath: ".bundle-preview.yaml",
        }),
      });

      await fix.session.apply("set_text", { text: "v2" });
      const saved = await fix.session.save();
      expect(saved.status).toBe("saved");
      if (saved.status !== "saved") throw new Error("expected saved");

      expect(fix.saveSpy).toHaveBeenCalledTimes(1);
      expect(fix.saveSpy.mock.calls[0]?.[0].previewPath).toBe(
        ".bundle-preview.yaml",
      );

      const derived = fix.store.get(saved.bundleCid)!;
      expect(derived.manifest).toEqual({
        title: "Legacy Note",
        description: "No preview yet",
        entry: "note.json",
        type: "type.json",
        preview: ".bundle-preview.yaml",
      });
      expect(derived.files.get("preview/cover.webp")).toEqual(VALID_WEBP);
      expect(
        parseBundlePreview(derived.files.get(".bundle-preview.yaml")!),
      ).toEqual({
        title: "Card for v2",
        description: "First preview",
        layout: "large",
        thumbnail: {
          path: "preview/cover.webp",
          alt: "WebP cover",
          width: 800,
          height: 450,
        },
      });
    });

    it("TC-C17 security rejections: blocks .bundle.yaml/type writes, missing previewPath file, conflicting previewPath, and malformed patches", async () => {
      const baseManifest: BundleManifest = {
        title: "Note",
        description: "",
        entry: "note.json",
        type: "type.json",
      };
      const baseFiles = {
        ".bundle.yaml": encodeUtf8(
          'title: Note\ndescription: ""\nentry: note.json\ntype: type.json\n',
        ),
        "type.json": encodeJson(noteType),
        "note.json": encodeJson({ text: "v1" }),
      };

      const badCases: readonly [
        string,
        NonNullable<
          BundleCodec<NoteModel, OpenFilePatch | OpenSavePatch>["save"]
        >,
        string,
      ][] = [
        [
          "OpenSavePatch writing .bundle.yaml",
          (model) => ({
            files: {
              "note.json": encodeJson(model),
              ".BUNDLE.YAML": encodeUtf8("hijack"),
            },
          }),
          "Bundle metadata",
        ],
        [
          "OpenSavePatch writing manifest.type",
          (model) => ({
            files: {
              "note.json": encodeJson(model),
              "type.json": encodeUtf8("hijack"),
            },
          }),
          "Bundle metadata",
        ],
        [
          "previewPath absent from files",
          (model) => ({
            files: { "note.json": encodeJson(model) },
            previewPath: ".bundle-preview.yaml",
          }),
          'must include ".bundle-preview.yaml"',
        ],
        [
          "previewPath conflicts with manifest.entry",
          (model) => ({
            files: { "note.json": encodeJson(model) },
            previewPath: "note.json",
          }),
          "conflicts with reserved bundle path",
        ],
        [
          "previewPath conflicts with manifest.type",
          (model) => ({
            files: {
              "note.json": encodeJson(model),
              "type.json": encodeUtf8("{}\n"),
            },
            previewPath: "type.json",
          }),
          "conflicts with reserved bundle path",
        ],
        [
          "empty previewPath",
          (model) => ({
            files: { "note.json": encodeJson(model) },
            previewPath: "",
          }),
          "Explicit non-empty previewPath",
        ],
        [
          "null patch return",
          () => null as unknown as OpenFilePatch,
          "byte file patches",
        ],
        [
          "non-Uint8Array in OpenSavePatch files",
          () =>
            ({
              files: { "note.json": "bad" },
              previewPath: ".bundle-preview.yaml",
            }) as unknown as OpenSavePatch,
          "byte file patches",
        ],
      ];

      for (const [, saveCodec, expectedError] of badCases) {
        const fix = await createBundleSessionFixture({
          initialManifest: baseManifest,
          initialFiles: baseFiles,
          saveCodec,
        });
        await fix.session.apply("set_text", { text: "v2" });
        await expect(fix.session.save()).rejects.toThrow(expectedError);
        expect(fix.saveSpy).not.toHaveBeenCalled();
      }
    });
  },
);

const VALID_SVG = encodeUtf8(
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 80"><rect width="120" height="80" fill="#fff"/></svg>',
);
const UNSAFE_SCRIPT_SVG = encodeUtf8(
  '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
);

describe(
  "TC-04.3 & TC-04.4: createCardPreviewPatch snapshotFiles",
  { tags: ["unit"] },
  () => {
    it("TC-04.3: atomically produces frozen OpenFilePatch with manifest, thumbnail, and defensively copied snapshotFiles", () => {
      const mutableThumb = new Uint8Array(VALID_PNG_A);
      const mutableSvg = new Uint8Array(VALID_SVG);
      const mutableWebp = new Uint8Array(VALID_WEBP);

      const preview: BundlePreviewMetadata = {
        title: "Order Domain",
        layout: "large",
        thumbnail: {
          path: "preview/thumb.png",
          alt: "Thumb",
          width: 640,
          height: 360,
        },
        snapshots: [
          {
            id: "state-order",
            path: "preview/state.svg",
            title: "State Machine",
            alt: "States",
            width: 1200,
            height: 800,
          },
          {
            id: "slide-01",
            path: "preview/slide-01.webp",
            title: "Slide 1",
          },
          {
            id: "cover-reuse",
            path: "preview/thumb.png",
          },
        ],
      };

      const patch = createCardPreviewPatch({
        previewPath: ".bundle-preview.yaml",
        preview,
        thumbnailBytes: mutableThumb,
        snapshotFiles: {
          "preview/state.svg": mutableSvg,
          "preview/slide-01.webp": mutableWebp,
          "preview/thumb.png": new Uint8Array(VALID_PNG_A),
        },
      });

      expect(Object.isFrozen(patch)).toBe(true);
      expect(Object.keys(patch).sort()).toEqual([
        ".bundle-preview.yaml",
        "preview/slide-01.webp",
        "preview/state.svg",
        "preview/thumb.png",
      ]);

      // Mutate caller buffers after patch creation
      mutableThumb.fill(0);
      mutableSvg.fill(0);
      mutableWebp.fill(0);

      expect(patch["preview/thumb.png"]).toEqual(VALID_PNG_A);
      expect(patch["preview/state.svg"]).toEqual(VALID_SVG);
      expect(patch["preview/slide-01.webp"]).toEqual(VALID_WEBP);
      expect(parseBundlePreview(patch[".bundle-preview.yaml"]!)).toEqual(
        preview,
      );

      // Empty snapshots array is omitted from YAML
      const emptySnapsPatch = createCardPreviewPatch({
        previewPath: ".bundle-preview.yaml",
        preview: { title: "Empty Snaps", snapshots: [] },
      });
      const yaml = new TextDecoder().decode(
        emptySnapsPatch[".bundle-preview.yaml"],
      );
      expect(yaml).not.toContain("snapshots:");
    });

    it("TC-04.4: rejects unsafe SVG, undeclared/conflicting/invalid snapshotFiles, magic mismatch, and oversized payloads", () => {
      // Non-plain snapshotFiles
      expect(() =>
        createCardPreviewPatch({
          previewPath: ".bundle-preview.yaml",
          preview: { title: "Bad" },
          snapshotFiles: [] as unknown as Record<string, Uint8Array>,
        }),
      ).toThrow("plain object");

      // Duplicate snapshot id
      expect(() =>
        createCardPreviewPatch({
          previewPath: ".bundle-preview.yaml",
          preview: {
            snapshots: [
              { id: "dup", path: "preview/a.svg" },
              { id: "dup", path: "preview/b.svg" },
            ],
          },
        }),
      ).toThrow();

      // Snapshot path conflicts with previewPath
      expect(() =>
        createCardPreviewPatch({
          previewPath: "preview/a.svg",
          preview: {
            snapshots: [{ id: "a", path: "preview/a.svg" }],
          },
          snapshotFiles: {
            "preview/a.svg": VALID_SVG,
          },
        }),
      ).toThrow("conflicts with previewPath");

      // Undeclared path in snapshotFiles
      expect(() =>
        createCardPreviewPatch({
          previewPath: ".bundle-preview.yaml",
          preview: {
            snapshots: [{ id: "a", path: "preview/a.svg" }],
          },
          snapshotFiles: {
            "preview/a.svg": VALID_SVG,
            "preview/undeclared.png": VALID_PNG_A,
          },
        }),
      ).toThrow("not declared in preview.snapshots");

      // Non-Uint8Array value in snapshotFiles
      expect(() =>
        createCardPreviewPatch({
          previewPath: ".bundle-preview.yaml",
          preview: {
            snapshots: [{ id: "a", path: "preview/a.svg" }],
          },
          snapshotFiles: {
            "preview/a.svg": "bad" as unknown as Uint8Array,
          },
        }),
      ).toThrow("Uint8Array");

      // Empty bytes
      expect(() =>
        createCardPreviewPatch({
          previewPath: ".bundle-preview.yaml",
          preview: {
            snapshots: [{ id: "a", path: "preview/a.svg" }],
          },
          snapshotFiles: {
            "preview/a.svg": new Uint8Array(0),
          },
        }),
      ).toThrow();

      // Unsafe SVG with <script>
      expect(() =>
        createCardPreviewPatch({
          previewPath: ".bundle-preview.yaml",
          preview: {
            snapshots: [{ id: "a", path: "preview/a.svg" }],
          },
          snapshotFiles: {
            "preview/a.svg": UNSAFE_SCRIPT_SVG,
          },
        }),
      ).toThrow();

      // Extension/magic mismatch
      expect(() =>
        createCardPreviewPatch({
          previewPath: ".bundle-preview.yaml",
          preview: {
            snapshots: [{ id: "a", path: "preview/a.webp" }],
          },
          snapshotFiles: {
            "preview/a.webp": VALID_PNG_A,
          },
        }),
      ).toThrow();

      // Oversized SVG (> 512 KiB)
      const oversizedSvg = encodeUtf8(
        `<svg xmlns="http://www.w3.org/2000/svg"><desc>${"x".repeat(524_289)}</desc></svg>`,
      );
      expect(() =>
        createCardPreviewPatch({
          previewPath: ".bundle-preview.yaml",
          preview: {
            snapshots: [{ id: "a", path: "preview/a.svg" }],
          },
          snapshotFiles: {
            "preview/a.svg": oversizedSvg,
          },
        }),
      ).toThrow();

      // Oversized raster (> 1 MiB)
      const oversizedPng = new Uint8Array(1_048_577);
      oversizedPng.set(VALID_PNG_A, 0);
      expect(() =>
        createCardPreviewPatch({
          previewPath: ".bundle-preview.yaml",
          preview: {
            snapshots: [{ id: "a", path: "preview/a.png" }],
          },
          snapshotFiles: {
            "preview/a.png": oversizedPng,
          },
        }),
      ).toThrow();

      // Conflicting bytes between thumbnailBytes and snapshotFiles on shared path
      expect(() =>
        createCardPreviewPatch({
          previewPath: ".bundle-preview.yaml",
          preview: {
            thumbnail: {
              path: "preview/thumb.png",
              alt: "",
              width: null,
              height: null,
            },
            snapshots: [{ id: "cover", path: "preview/thumb.png" }],
          },
          thumbnailBytes: VALID_PNG_A,
          snapshotFiles: {
            "preview/thumb.png": VALID_PNG_B,
          },
        }),
      ).toThrow("Conflicting bytes");
    });
  },
);
