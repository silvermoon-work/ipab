import { describe, expect, it, vi } from "vitest";
import { memoryTree, type ReadonlyFileTree } from "@ipab/bundle-builder";
import { IpfsStore } from "@ipab/ipfs-store";
import { CID } from "multiformats/cid";
import {
  projectOutputTree,
  templateRenderExample,
  templateOutputTree,
  templateParameterRows,
} from "../src/template-presentation.js";
import type { TemplateDefinition } from "../src/template-definition.js";
import * as templateSources from "../src/template-source.js";

const cid = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const definition: TemplateDefinition = {
  version: 1,
  root: "project",
  render: { suffix: ".liquid" },
  parameters: {
    name: { type: "string", required: true },
    description: { type: "string", default: "" },
    enabled: { type: "boolean", default: false },
    count: { type: "number", default: 0 },
    empty: { type: "json", default: null },
    options: { type: "json", default: { key: "value" } },
    input: { type: "string", required: true },
    supplied: { type: "string", required: true, default: "already supplied" },
    optional: { type: "string" },
  },
};

describe("template show presentation", { tags: ["unit"] }, () => {
  it("describes real init inputs and preserves falsy, JSON and absent defaults", () => {
    expect(templateParameterRows(definition)).toEqual([
      ["name", "string", "yes", "-", "NAME positional"],
      ["description", "string", "no", '""', "--description TEXT"],
      ["count", "number", "no", "0", "--param count=VALUE"],
      ["empty", "json", "no", "null", "--param empty=VALUE"],
      ["enabled", "boolean", "no", "false", "--param enabled=VALUE"],
      ["input", "string", "yes", "-", "--param input=VALUE"],
      ["optional", "string", "no", "-", "--param optional=VALUE"],
      ["options", "json", "no", '{"key":"value"}', "--param options=VALUE"],
      [
        "supplied",
        "string",
        "no",
        '"already supplied"',
        "--param supplied=VALUE",
      ],
    ]);
  });
  it("includes mandatory inputs, the selected Swarm and nested selector with shell-specific escaping", () => {
    expect(
      templateRenderExample("team/node", "work", definition, "posix"),
    ).toBe(
      "ipab --swarm 'work' templates render 'team/node' 'my-project' --param 'input=VALUE'",
    );
    expect(
      templateRenderExample(
        "team/a'$(whoami);`x",
        "https://example.test/a?x='&b=$HOME",
        definition,
        "powershell",
      ),
    ).toBe(
      "ipab --swarm 'https://example.test/a?x=''&b=$HOME' templates render 'team/a''$(whoami);`x' 'my-project' --param 'input=VALUE'",
    );
    expect(
      templateRenderExample("team/a'b", "work", definition, "posix"),
    ).toContain("'team/a'\\''b'");
    expect(() =>
      templateRenderExample("bad\nselector", "work", definition, "posix"),
    ).toThrow("control characters");
  });
  it("lists actual output paths deterministically without reading or rendering project files", async () => {
    const tree = memoryTree(
      new Map([
        ["project/z.txt", new Uint8Array()],
        [
          "project/README.md.liquid",
          new TextEncoder().encode("{% unsupported code %}"),
        ],
        ["project/src/main.ts.liquid", new Uint8Array()],
        ["project/literal.liquid/file.txt", new Uint8Array()],
      ]),
    );
    const read = vi
      .fn<ReadonlyFileTree["read"]>()
      .mockRejectedValue(new Error("must not read or render"));
    expect(
      await projectOutputTree({
        list: (path, options) => tree.list(path, options),
        read,
      }),
    ).toEqual({
      entries: [
        { path: "README.md", kind: "file" },
        { path: "literal.liquid", kind: "directory" },
        { path: "literal.liquid/file.txt", kind: "file" },
        { path: "src", kind: "directory" },
        { path: "src/main.ts", kind: "file" },
        { path: "z.txt", kind: "file" },
      ],
      truncated: undefined,
    });
    expect(read).not.toHaveBeenCalled();
  });
  it("reports bounded entry/depth truncation, validates init path collisions and propagates source failures", async () => {
    const files = memoryTree(
      new Map(
        Array.from({ length: 65 }, (_, i) => [
          `project/file${String(i).padStart(2, "0")}.liquid`,
          new Uint8Array(),
        ]),
      ),
    );
    const bounded = await projectOutputTree(files);
    expect(bounded.entries).toHaveLength(64);
    expect(bounded.truncated).toContain("entry limit");
    const deep = await projectOutputTree(
      memoryTree(
        new Map([[`project/${"dir/".repeat(12)}file.txt`, new Uint8Array()]]),
      ),
    );
    expect(deep.entries.length).toBeLessThan(12);
    expect(deep.truncated).toContain("depth limit");
    await expect(
      projectOutputTree(
        memoryTree(
          new Map([
            ["project/readme", new Uint8Array()],
            ["project/README.liquid", new Uint8Array()],
          ]),
        ),
      ),
    ).rejects.toThrow("Duplicate or overlapping");
    await expect(
      projectOutputTree(
        memoryTree(new Map([["project/dist/file", new Uint8Array()]])),
      ),
    ).rejects.toThrow("Unsafe template output path");
    const broken: ReadonlyFileTree = {
      list: () => Promise.reject(new Error("source unavailable")),
      read: () => Promise.reject(new Error("not used")),
    };
    await expect(projectOutputTree(broken)).rejects.toThrow(
      "source unavailable",
    );
  });
  it("bounds source-read work and bytes but never treats genuine source errors as an empty preview", async () => {
    const store = IpfsStore.fromClient({
      block: { get: () => Promise.reject(new Error("source unavailable")) },
    });
    const source = vi
      .spyOn(templateSources, "templateSource")
      .mockImplementation(async (_input, options) => {
        try {
          for (let i = 0; i < 513; i++)
            await options.resolveCid!(CID.parse(cid), {});
        } catch (cause) {
          throw new Error(`Bundle source context: ${String(cause)}`, { cause });
        }
        throw new Error("read limit did not stop traversal");
      });
    const read = vi
      .spyOn(store.block, "get")
      .mockResolvedValue(new Uint8Array(1));
    try {
      expect(await templateOutputTree(store, cid)).toEqual({
        entries: [],
        truncated: "content read limit (512)",
      });
      expect(read).toHaveBeenCalledTimes(512);
      read.mockResolvedValue(new Uint8Array(1024 * 1024));
      expect((await templateOutputTree(store, cid)).truncated).toContain(
        "content byte limit",
      );
      read.mockRejectedValue(new Error("source unavailable"));
      await expect(templateOutputTree(store, cid)).rejects.toThrow(
        "source unavailable",
      );
    } finally {
      source.mockRestore();
      await store.close();
    }
  });
});
