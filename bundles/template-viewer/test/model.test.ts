import { describe, expect, it } from "vitest";
import { buildRenderCommand } from "../src/shared/cli-command.js";
import {
  assertUniqueOutputPaths,
  canonicalTemplateSchemaCid,
  initialParameterInputs,
  isTemplateBundleViewData,
  parseTemplateDefinition,
  resolveParameterValues,
  templateOutputPath,
  type TemplateBundleViewData,
  type TemplateDefinition,
} from "../src/shared/model.js";
import {
  decodeBase64,
  renderedFileBytes,
  renderTemplateFiles,
  utf8Bytes,
} from "../src/shared/render.js";
import { buildZipArchive, crc32 } from "../src/shared/zip.js";

const sampleDefinition: TemplateDefinition = {
  version: 1,
  root: "project",
  render: { suffix: ".liquid" },
  parameters: {
    name: { type: "string", required: true },
    description: { type: "string", default: "" },
    port: { type: "number", default: 3000 },
    strict: { type: "boolean", required: true },
    extra: { type: "json" },
    dep: { type: "string", required: true },
  },
};

function sampleViewData(): TemplateBundleViewData {
  return {
    mode: "cid",
    sourceLabel: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
    cid: "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi",
    title: "Sample Template",
    description: "Demo",
    entry: "template.yaml",
    schemaCid: canonicalTemplateSchemaCid,
    definition: sampleDefinition,
    files: [
      {
        sourcePath: "project/package.json.liquid",
        outputPath: "package.json",
        isLiquid: true,
        encoding: "utf8",
        content:
          '{"name":{{ name | json }},"desc":{{ description | json }},"port":{{ port }},"strict":{{ strict }}}',
        sizeBytes: 96,
        truncated: false,
      },
      {
        sourcePath: "project/README.md",
        outputPath: "README.md",
        isLiquid: false,
        encoding: "utf8",
        content: "# Static\n",
        sizeBytes: 9,
        truncated: false,
      },
      {
        sourcePath: "project/icon.bin",
        outputPath: "icon.bin",
        isLiquid: false,
        encoding: "base64",
        content: Buffer.from([0, 1, 2, 255]).toString("base64"),
        sizeBytes: 4,
        truncated: false,
      },
    ],
    totalBytes: 109,
    truncatedCount: 0,
  };
}

describe(
  "template-viewer model, render, cli command and zip",
  { tags: ["unit"] },
  () => {
    it("validates template definitions and rejects malformed ones", () => {
      expect(parseTemplateDefinition(sampleDefinition)).toEqual(
        sampleDefinition,
      );
      expect(() => parseTemplateDefinition(null)).toThrow(/must be an object/);
      expect(() =>
        parseTemplateDefinition({ ...sampleDefinition, version: 2 }),
      ).toThrow(/version: 1/);
      expect(() =>
        parseTemplateDefinition({
          ...sampleDefinition,
          parameters: {
            name: { type: "string", required: true },
            description: { type: "string", default: "non-empty" },
          },
        }),
      ).toThrow(/default ''/);
      expect(() =>
        parseTemplateDefinition({
          ...sampleDefinition,
          parameters: {
            ...sampleDefinition.parameters,
            "1bad": { type: "string" },
          },
        }),
      ).toThrow(/Invalid template parameter name/);
      expect(() =>
        parseTemplateDefinition({
          ...sampleDefinition,
          parameters: {
            ...sampleDefinition.parameters,
            badType: { type: "date" },
          },
        }),
      ).toThrow(/Invalid template parameter declaration/);
      expect(() =>
        parseTemplateDefinition({
          ...sampleDefinition,
          parameters: {
            ...sampleDefinition.parameters,
            badDefault: { type: "number", default: "nope" },
          },
        }),
      ).toThrow(/must be number/);
      expect(() =>
        parseTemplateDefinition({
          ...sampleDefinition,
          parameters: {
            ...sampleDefinition.parameters,
            badJson: {
              type: "json",
              default: JSON.parse('{"__proto__":1}') as unknown,
            },
          },
        }),
      ).toThrow(/Unsafe template JSON key/);
    });

    it("normalizes output paths and detects collisions and unsafe paths", () => {
      expect(templateOutputPath("project/package.json.liquid")).toEqual({
        outputPath: "package.json",
        isLiquid: true,
      });
      expect(templateOutputPath("project/src/main.ts")).toEqual({
        outputPath: "src/main.ts",
        isLiquid: false,
      });
      expect(() => templateOutputPath("other/file.txt")).toThrow(/project\//);
      expect(() => templateOutputPath("project/../escape")).toThrow(/Unsafe/);
      expect(() => templateOutputPath("project/node_modules/a.js")).toThrow(
        /Unsafe template output path/,
      );
      expect(() => templateOutputPath("project/CON.txt")).toThrow(
        /Unsafe template output path/,
      );
      expect(() => {
        assertUniqueOutputPaths(["a/b", "A/B"]);
      }).toThrow(/Duplicate/);
      expect(() => {
        assertUniqueOutputPaths(["a", "a/b"]);
      }).toThrow(/overlapping/);
    });

    it("initializes and resolves typed parameters", () => {
      const inputs = initialParameterInputs(sampleDefinition);
      expect(inputs).toEqual({
        name: "my-project",
        description: "",
        dep: "example-dep",
        extra: "",
        port: "3000",
        strict: "false",
      });

      const resolved = resolveParameterValues(sampleDefinition, inputs);
      expect(resolved.ok).toBe(true);
      expect(resolved.values).toEqual({
        name: "my-project",
        description: "",
        dep: "example-dep",
        extra: null,
        port: 3000,
        strict: false,
      });

      const bad = resolveParameterValues(sampleDefinition, {
        ...inputs,
        name: "",
        port: "not-a-number",
        strict: "",
        extra: "{bad",
      });
      expect(bad.ok).toBe(false);
      expect(bad.errors.name).toMatch(/required/);
      expect(bad.errors.port).toBeTruthy();
      expect(bad.errors.strict).toMatch(/required/);
      expect(bad.errors.extra).toBeTruthy();
    });

    it("renders liquid templates with strict variables and safe filters", () => {
      const data = sampleViewData();
      const resolved = resolveParameterValues(
        data.definition,
        initialParameterInputs(data.definition),
      );
      const rendered = renderTemplateFiles(data.files, resolved.values);
      expect(rendered[0]?.error).toBeNull();
      expect(JSON.parse(rendered[0]!.renderedText!)).toEqual({
        name: "my-project",
        desc: "",
        port: 3000,
        strict: false,
      });
      expect(rendered[1]?.renderedText).toBe("# Static\n");
      expect(rendered[2]?.renderedText).toBeNull();
      expect(Array.from(renderedFileBytes(rendered[2]!)!)).toEqual([
        0, 1, 2, 255,
      ]);
      expect(Array.from(decodeBase64(data.files[2]!.content))).toEqual([
        0, 1, 2, 255,
      ]);

      const broken = renderTemplateFiles(
        [
          {
            sourcePath: "project/bad.liquid",
            outputPath: "bad",
            isLiquid: true,
            encoding: "utf8",
            content: "{{ missingVar }}",
            sizeBytes: 16,
            truncated: false,
          },
          {
            sourcePath: "project/cut.liquid",
            outputPath: "cut",
            isLiquid: true,
            encoding: "utf8",
            content: "",
            sizeBytes: 999999,
            truncated: true,
          },
        ],
        resolved.values,
      );
      expect(broken[0]?.error).toMatch(/missingVar/);
      expect(renderedFileBytes(broken[0]!)).toBeNull();
      expect(broken[1]?.error).toMatch(/truncated/);
    });

    it("builds PowerShell and POSIX CLI render commands", () => {
      const data = sampleViewData();
      const inputs = {
        ...initialParameterInputs(data.definition),
        name: "demo's",
        description: "My desc",
        port: "8080",
      };
      const ps = buildRenderCommand(data, inputs, "powershell", "./out");
      expect(ps.error).toBeNull();
      expect(ps.command).toContain("'demo''s'");
      expect(ps.command).toContain("--description 'My desc'");
      expect(ps.command).toContain("--param 'port=8080'");
      expect(ps.command).toContain("'./out'");

      const posix = buildRenderCommand(data, inputs, "posix");
      expect(posix.error).toBeNull();
      expect(posix.command).toContain("'demo'\\''s'");

      const invalid = buildRenderCommand(
        data,
        { ...inputs, description: "line1\nline2" },
        "posix",
      );
      expect(invalid.command).toBeNull();
      expect(invalid.error).toMatch(/control characters/);

      // Folder mode with default parameter omitted and empty name falling back
      const folderCmd = buildRenderCommand(
        { ...data, mode: "folder", cid: null, sourceLabel: "./templates/node" },
        { name: "", description: "", port: "3000", strict: "false", extra: "" },
        "posix",
      );
      expect(folderCmd.error).toBeNull();
      expect(folderCmd.command).toContain("'./templates/node'");
      expect(folderCmd.command).toContain("'my-project'");
      expect(folderCmd.command).not.toContain("port=3000");
    });

    it("creates valid uncompressed ZIP archives with CRC-32", () => {
      expect(crc32(utf8Bytes("123456789"))).toBe(0xcbf43926);
      const archive = buildZipArchive([
        { path: "hello.txt", bytes: utf8Bytes("hello world") },
        { path: "sub/中文.txt", bytes: utf8Bytes("你好") },
      ]);
      const view = new DataView(archive.buffer);
      expect(view.getUint32(0, true)).toBe(0x04034b50);
      // EOCD is the last 22 bytes
      const eocdOffset = archive.length - 22;
      expect(view.getUint32(eocdOffset, true)).toBe(0x06054b50);
      expect(view.getUint16(eocdOffset + 8, true)).toBe(2);
      expect(view.getUint16(eocdOffset + 10, true)).toBe(2);
      const cdOffset = view.getUint32(eocdOffset + 16, true);
      expect(view.getUint32(cdOffset, true)).toBe(0x02014b50);
    });

    it("type-guards TemplateBundleViewData", () => {
      expect(isTemplateBundleViewData(sampleViewData())).toBe(true);
      expect(isTemplateBundleViewData(null)).toBe(false);
      expect(isTemplateBundleViewData({ mode: "other" })).toBe(false);
    });
  },
);
