import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import type { OpenBundleReader } from "@ipab/open-sdk";
import { templateBundleType } from "../src/server/app.js";
import { loadTemplateBundle } from "../src/server/load.js";
import { canonicalTemplateSchemaCid } from "../src/shared/model.js";

const SAMPLE_CID =
  "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";

const BASE_TEMPLATE_YAML = [
  "version: 1",
  "root: project",
  "render:",
  "  suffix: .liquid",
  "parameters:",
  "  name:",
  "    type: string",
  "    required: true",
  "  description:",
  "    type: string",
  '    default: ""',
  "",
].join("\n");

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

function makeBundle(
  files: Record<string, Uint8Array | string>,
  overrides: Partial<OpenBundleReader["manifest"]> = {},
): OpenBundleReader {
  return {
    cid: SAMPLE_CID,
    typeCid: canonicalTemplateSchemaCid,
    type: structuredClone(templateBundleType),
    manifest: {
      title: overrides.title ?? "Sample Template",
      description: overrides.description ?? "From store",
      entry: overrides.entry ?? "template.yaml",
      type: overrides.type ?? ".bundle-type.yaml",
    },
    files: Object.keys(files),
    readFile(path) {
      const content = files[path];
      if (content === undefined) {
        return Promise.reject(new Error(`Missing file: ${path}`));
      }
      return Promise.resolve(streamOf(content));
    },
  };
}

async function listRecursive(dir: string, prefix = ""): Promise<string[]> {
  const entries = (await readdir(dir, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  );
  const out: string[] = [];
  for (const entry of entries) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...(await listRecursive(join(dir, entry.name), rel)));
    } else if (entry.isFile()) {
      out.push(rel);
    }
  }
  return out;
}

describe("template-viewer OpenBundleReader loader", { tags: ["unit"] }, () => {
  it("loads the real node template including .liquid and static files", async () => {
    const nodeTemplate = fileURLToPath(
      new URL("../../../templates/node", import.meta.url),
    );
    const allFiles = await listRecursive(nodeTemplate);
    const bundle: OpenBundleReader = {
      cid: SAMPLE_CID,
      typeCid: canonicalTemplateSchemaCid,
      type: structuredClone(templateBundleType),
      manifest: {
        title: "IPAB Node Project Template",
        description: "Node template",
        entry: "template.yaml",
        type: ".bundle-type.yaml",
      },
      files: allFiles,
      async readFile(path) {
        const bytes = await readFile(join(nodeTemplate, ...path.split("/")));
        return streamOf(bytes);
      },
    };

    const data = await loadTemplateBundle(bundle);
    expect(data.mode).toBe("cid");
    expect(data.cid).toBe(SAMPLE_CID);
    expect(data.title).toBe("IPAB Node Project Template");
    expect(data.schemaCid).toBe(canonicalTemplateSchemaCid);
    expect(
      data.files.some((f) => f.outputPath === "package.json" && f.isLiquid),
    ).toBe(true);
    expect(
      data.files.some((f) => f.outputPath === "src/main.ts" && !f.isLiquid),
    ).toBe(true);
  });

  it("loads liquid, static text, and binary files from a bundle", async () => {
    const bundle = makeBundle(
      {
        "template.yaml": BASE_TEMPLATE_YAML,
        "project/hello.txt.liquid": "Hello {{ name }}",
        "project/plain.txt": "plain text",
        "project/logo.bin": new Uint8Array([0, 255, 1, 2]),
        "project/raw.bin": new Uint8Array([0xff, 0xfe]),
      },
      { title: "CID Template", description: "From store" },
    );

    const result = await loadTemplateBundle(bundle);
    expect(result.mode).toBe("cid");
    expect(result.cid).toBe(SAMPLE_CID);
    expect(result.files).toHaveLength(4);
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
    expect(result.files[2]).toMatchObject({
      outputPath: "plain.txt",
      isLiquid: false,
      encoding: "utf8",
      content: "plain text",
    });
    expect(result.files[3]).toMatchObject({
      outputPath: "raw.bin",
      isLiquid: false,
      encoding: "base64",
    });
  });

  it("rejects empty project trees, invalid UTF-8 liquid, and truncates oversized payloads", async () => {
    const emptyBundle = makeBundle({ "template.yaml": BASE_TEMPLATE_YAML });
    await expect(loadTemplateBundle(emptyBundle)).rejects.toThrow(
      /must contain files/,
    );

    const badLiquid = makeBundle({
      "template.yaml": BASE_TEMPLATE_YAML,
      "project/bad.txt.liquid": new Uint8Array([0xff, 0xfe]),
    });
    await expect(loadTemplateBundle(badLiquid)).rejects.toThrow(/valid UTF-8/);

    const binBytes = new Uint8Array(500_000);
    binBytes[0] = 0;
    const bigBundle = makeBundle({
      "template.yaml": BASE_TEMPLATE_YAML,
      "project/a.txt": "x".repeat(400_000),
      "project/b.txt.liquid": "x".repeat(400_000),
      "project/c.bin": binBytes,
    });
    const bigResult = await loadTemplateBundle(bigBundle);
    expect(bigResult.truncatedCount).toBe(2);
    expect(bigResult.files[0]?.truncated).toBe(false);
    expect(bigResult.files[1]?.truncated).toBe(true);
    expect(bigResult.files[2]?.truncated).toBe(true);
  });
});
