import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createTemplatePreparer,
  resolveTemplateSource,
  type TemplateViewerContext,
} from "../src/server/load.js";
import { canonicalTemplateSchemaCid } from "../src/shared/model.js";

const tempDirs: string[] = [];
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function streamOf(bytes: Uint8Array | string): ReadableStream<Uint8Array> {
  const data =
    typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes;
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(data);
      controller.close();
    },
  });
}

describe("template-viewer server loader", { tags: ["unit"] }, () => {
  it("resolves folder, --folder and CID arguments and rejects invalid forms", async () => {
    const nodeTemplate = fileURLToPath(
      new URL("../../../templates/node", import.meta.url),
    );
    expect(await resolveTemplateSource([nodeTemplate, "--no-open"])).toEqual({
      folder: resolve(nodeTemplate),
    });
    expect(
      await resolveTemplateSource(["--folder", nodeTemplate, "--no-open"]),
    ).toEqual({
      folder: resolve(nodeTemplate),
    });
    const cid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
    expect(await resolveTemplateSource([cid])).toEqual({ contentCid: cid });

    await expect(resolveTemplateSource([])).rejects.toThrow(
      /Expected one folder or CID/,
    );
    await expect(resolveTemplateSource(["a", "b"])).rejects.toThrow(
      /Expected one folder or CID/,
    );
    await expect(resolveTemplateSource(["not-a-cid-or-dir"])).rejects.toThrow(
      /Unknown viewer folder or exact CID/,
    );
  });

  it("loads a real template folder including .liquid and static files", async () => {
    const nodeTemplate = fileURLToPath(
      new URL("../../../templates/node", import.meta.url),
    );
    const preparer = createTemplatePreparer(
      { folder: nodeTemplate },
      { appCid: "app", readFile: vi.fn() },
    );
    const controller = new AbortController();
    const data = await preparer(
      {
        version: 1,
        root: "project",
        render: { suffix: ".liquid" },
        parameters: {
          name: { type: "string", required: true },
          description: { type: "string", default: "" },
        },
      },
      {
        signal: controller.signal,
        async readFile(path) {
          const bytes = await readFile(join(nodeTemplate, ...path.split("/")));
          return streamOf(bytes);
        },
      },
    );

    expect(data.mode).toBe("folder");
    expect(data.title).toBe("IPAB Node Project Template");
    expect(data.schemaCid).toBe(canonicalTemplateSchemaCid);
    expect(
      data.files.some((f) => f.outputPath === "package.json" && f.isLiquid),
    ).toBe(true);
    expect(
      data.files.some((f) => f.outputPath === "src/main.ts" && !f.isLiquid),
    ).toBe(true);
  });

  it("loads CID mode via inspectBundle and handles binary and ignored files", async () => {
    const cid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
    const files: Record<string, Uint8Array | string> = {
      ".bundle.yaml":
        "title: CID Template\ndescription: From store\nentry: template.yaml\ntype: .bundle-type.yaml\n",
      "project/hello.txt.liquid": "Hello {{ name }}",
      "project/logo.bin": new Uint8Array([0, 255, 1, 2]),
    };
    const context: TemplateViewerContext = {
      appCid: "app",
      readFile: vi.fn(),
      inspectBundle: vi.fn().mockResolvedValue({
        targetCid: cid,
        cid,
        title: "CID Template",
        description: "From store",
        entry: "template.yaml",
        contentType: "application/yaml",
        schemaCid: canonicalTemplateSchemaCid,
        files: Object.keys(files),
      }),
    };
    const preparer = createTemplatePreparer({ contentCid: cid }, context);
    const result = await preparer(
      {
        version: 1,
        root: "project",
        render: { suffix: ".liquid" },
        parameters: {
          name: { type: "string", required: true },
          description: { type: "string", default: "" },
        },
      },
      {
        signal: new AbortController().signal,
        readFile: (path) => Promise.resolve(streamOf(files[path]!)),
      },
    );

    expect(result.mode).toBe("cid");
    expect(result.cid).toBe(cid);
    expect(result.files).toHaveLength(2);
    expect(result.files[0]).toMatchObject({
      outputPath: "hello.txt",
      isLiquid: true,
      encoding: "utf8",
      content: "Hello {{ name }}",
    });
    expect(result.files[1]).toMatchObject({
      outputPath: "logo.bin",
      isLiquid: false,
      encoding: "base64",
    });
  });

  it("rejects CID mode without inspectBundle and respects .bundle-ignore in folder mode", async () => {
    const cid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
    const missingInspect = createTemplatePreparer(
      { contentCid: cid },
      { appCid: "app", readFile: vi.fn() },
    );
    await expect(
      missingInspect(
        {
          version: 1,
          root: "project",
          render: { suffix: ".liquid" },
          parameters: {
            name: { type: "string", required: true },
            description: { type: "string", default: "" },
          },
        },
        {
          signal: new AbortController().signal,
          readFile: () =>
            Promise.resolve(
              streamOf(
                "title: T\nentry: template.yaml\ntype: .bundle-type.yaml\n",
              ),
            ),
        },
      ),
    ).rejects.toThrow(/inspectBundle/);

    const dir = await mkdtemp(join(tmpdir(), "ipab-tv-test-"));
    tempDirs.push(dir);
    await mkdir(join(dir, "project", "ignored-dir"), { recursive: true });
    await writeFile(
      join(dir, ".bundle.yaml"),
      "title: Ignored Test\nentry: template.yaml\ntype: .bundle-type.yaml\n",
    );
    await writeFile(
      join(dir, ".bundle-ignore"),
      "project/ignored-dir/\nproject/skip-file.txt\n",
    );
    await writeFile(join(dir, "project", "keep.txt"), "ok");
    await writeFile(join(dir, "project", "skip-file.txt"), "skip");
    await writeFile(join(dir, "project", "ignored-dir", "skip.txt"), "skip");
    await writeFile(
      join(dir, "project", "raw.bin"),
      new Uint8Array([0xff, 0xfe]),
    );

    const preparer = createTemplatePreparer(
      { folder: dir },
      { appCid: "app", readFile: vi.fn() },
    );
    const loaded = await preparer(
      {
        version: 1,
        root: "project",
        render: { suffix: ".liquid" },
        parameters: {
          name: { type: "string", required: true },
          description: { type: "string", default: "" },
        },
      },
      {
        signal: new AbortController().signal,
        async readFile(path) {
          return streamOf(await readFile(join(dir, ...path.split("/"))));
        },
      },
    );
    expect(loaded.files.map((f) => f.outputPath)).toEqual([
      "keep.txt",
      "raw.bin",
    ]);
    expect(loaded.files[1]?.encoding).toBe("base64");

    // Folder without .bundle-ignore also loads cleanly
    const noIgnoreDir = await mkdtemp(join(tmpdir(), "ipab-tv-noignore-"));
    tempDirs.push(noIgnoreDir);
    await mkdir(join(noIgnoreDir, "project"), { recursive: true });
    await writeFile(
      join(noIgnoreDir, ".bundle.yaml"),
      "title: Plain\nentry: template.yaml\ntype: .bundle-type.yaml\n",
    );
    await writeFile(join(noIgnoreDir, "project", "a.txt"), "a");
    const plainLoaded = await createTemplatePreparer(
      { folder: noIgnoreDir },
      { appCid: "app", readFile: vi.fn() },
    )(
      {
        version: 1,
        root: "project",
        render: { suffix: ".liquid" },
        parameters: {
          name: { type: "string", required: true },
          description: { type: "string", default: "" },
        },
      },
      {
        signal: new AbortController().signal,
        async readFile(path) {
          return streamOf(
            await readFile(join(noIgnoreDir, ...path.split("/"))),
          );
        },
      },
    );
    expect(plainLoaded.files.map((f) => f.outputPath)).toEqual(["a.txt"]);

    // Non-ENOENT error while reading .bundle-ignore is rethrown
    await expect(
      createTemplatePreparer(
        { folder: noIgnoreDir },
        { appCid: "app", readFile: vi.fn() },
      )(
        {
          version: 1,
          root: "project",
          render: { suffix: ".liquid" },
          parameters: {
            name: { type: "string", required: true },
            description: { type: "string", default: "" },
          },
        },
        {
          signal: new AbortController().signal,
          async readFile(path) {
            if (path === ".bundle-ignore") throw new Error("EACCES denied");
            return streamOf(
              await readFile(join(noIgnoreDir, ...path.split("/"))),
            );
          },
        },
      ),
    ).rejects.toThrow(/EACCES denied/);
  });

  it("rejects non-directory files, empty project trees, invalid UTF-8 liquid, and truncates oversized payloads", async () => {
    const dir = await mkdtemp(join(tmpdir(), "ipab-tv-edge-"));
    tempDirs.push(dir);
    const plainFile = join(dir, "plain.txt");
    await writeFile(plainFile, "hello");
    await expect(resolveTemplateSource([plainFile])).rejects.toThrow(
      /not a directory/,
    );
    await expect(resolveTemplateSource(["--folder"])).rejects.toThrow(
      /Expected one folder or CID/,
    );
    await expect(resolveTemplateSource(["--folder", ""])).rejects.toThrow(
      /1..4096/,
    );

    // Empty project dir
    await mkdir(join(dir, "empty", "project"), { recursive: true });
    await writeFile(
      join(dir, "empty", ".bundle.yaml"),
      "title: Empty\nentry: template.yaml\ntype: .bundle-type.yaml\n",
    );
    const emptyPreparer = createTemplatePreparer(
      { folder: join(dir, "empty") },
      { appCid: "app", readFile: vi.fn() },
    );
    const baseDef = {
      version: 1,
      root: "project",
      render: { suffix: ".liquid" },
      parameters: {
        name: { type: "string", required: true },
        description: { type: "string", default: "" },
      },
    };
    await expect(
      emptyPreparer(baseDef, {
        signal: new AbortController().signal,
        async readFile(path) {
          return streamOf(
            await readFile(join(dir, "empty", ...path.split("/"))),
          );
        },
      }),
    ).rejects.toThrow(/must contain files/);

    // Invalid UTF-8 liquid file
    const cid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
    const badLiquidContext: TemplateViewerContext = {
      appCid: "app",
      readFile: vi.fn(),
      inspectBundle: vi.fn().mockResolvedValue({
        targetCid: cid,
        cid,
        title: "Bad",
        description: "",
        entry: "template.yaml",
        contentType: "application/yaml",
        schemaCid: canonicalTemplateSchemaCid,
        files: ["project/bad.txt.liquid"],
      }),
    };
    const badLiquid = createTemplatePreparer(
      { contentCid: cid },
      badLiquidContext,
    );
    await expect(
      badLiquid(baseDef, {
        signal: new AbortController().signal,
        readFile(path) {
          if (path === ".bundle.yaml")
            return Promise.resolve(
              streamOf(
                "title: Bad\nentry: template.yaml\ntype: .bundle-type.yaml\n",
              ),
            );
          return Promise.resolve(streamOf(new Uint8Array([0xff, 0xfe])));
        },
      }),
    ).rejects.toThrow(/valid UTF-8/);

    // Truncation when total content exceeds 640 KiB
    const bigContext: TemplateViewerContext = {
      appCid: "app",
      readFile: vi.fn(),
      inspectBundle: vi.fn().mockResolvedValue({
        targetCid: cid,
        cid,
        title: "Big",
        description: "",
        entry: "template.yaml",
        contentType: "application/yaml",
        schemaCid: canonicalTemplateSchemaCid,
        files: ["project/a.txt", "project/b.txt.liquid", "project/c.bin"],
      }),
    };
    const bigPreparer = createTemplatePreparer({ contentCid: cid }, bigContext);
    const bigResult = await bigPreparer(baseDef, {
      signal: new AbortController().signal,
      readFile(path) {
        if (path === ".bundle.yaml")
          return Promise.resolve(
            streamOf(
              "title: Big\nentry: template.yaml\ntype: .bundle-type.yaml\n",
            ),
          );
        if (path === "project/c.bin") {
          const bytes = new Uint8Array(500_000);
          bytes[0] = 0;
          return Promise.resolve(streamOf(bytes));
        }
        return Promise.resolve(streamOf("x".repeat(400_000)));
      },
    });
    expect(bigResult.truncatedCount).toBe(2);
    expect(bigResult.files[0]?.truncated).toBe(false);
    expect(bigResult.files[1]?.truncated).toBe(true);
    expect(bigResult.files[2]?.truncated).toBe(true);
  });
});
