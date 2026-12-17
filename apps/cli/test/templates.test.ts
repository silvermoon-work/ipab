import { describe, expect, it } from "vitest";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { IpfsStore } from "@ipab/ipfs-store";
import { CID } from "multiformats/cid";
import {
  encodeBundleCar,
  memoryTree,
  streamChunks,
} from "@ipab/bundle-builder";
import { templateSchema } from "../src/template-definition.js";
import {
  inspectTemplate,
  templatePublicationSource,
} from "../src/templates.js";
import { help, parse } from "../src/cli.js";
import { schemaCar } from "./helpers.js";

const cid = "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";

describe("template command syntax", { tags: ["unit"] }, () => {
  it("requires the explicit render template first and rejects removed entry points", () => {
    expect(
      parse([
        "template",
        "render",
        ".\\template.car",
        "my-app",
        "-o",
        "output",
        "--description",
        "",
        "--param",
        "enabled=false",
        "--no-refresh",
        "--json",
      ]),
    ).toMatchObject({
      path: "template render",
      positional: [".\\template.car", "my-app"],
      options: { output: "output", description: "", "no-refresh": true },
      parameters: ["enabled=false"],
      flags: { json: true },
    });
    expect(
      parse([
        "template",
        "render",
        "ipab://work/custom/node",
        "my-app",
        "--output",
        "custom-dir",
      ]),
    ).toMatchObject({
      positional: ["ipab://work/custom/node", "my-app"],
      options: { output: "custom-dir" },
    });
    for (const args of [
      ["init", "hello"],
      ["init", "--help"],
      ["template", "render", "node", "hello", "--template", "node"],
      ["template", "render", "node", "app", "positional-dir"],
    ])
      expect(() => parse(args)).toThrow();
    for (const args of [
      ["template", "render"],
      ["template", "render", "node"],
      ["template", "render", "node", "app", "dir", "extra"],
      [
        "template",
        "render",
        "node",
        "app",
        "--swarm",
        "work",
        "--swarm",
        "team",
      ],
    ])
      expect(() => parse(args)).toThrow();
  });
  it("supports bare group help, one command-local target and read refresh", () => {
    expect(parse(["template"]).help).toBe(true);
    expect(help("template")).toContain("rm");
    expect(help("template")).toContain("publish");
    const parsed = parse([
      "template",
      "show",
      "team/node",
      "--swarm",
      "work",
      "--json",
      "--refresh",
    ]);
    expect(parsed).toMatchObject({
      flags: { json: true, swarm: "work" },
      path: "template show",
      positional: ["team/node"],
      options: { refresh: true },
    });
    expect(parse(["template", "list", "--no-refresh"]).options).toEqual({
      "no-refresh": true,
    });
    expect(
      parse(["template", "publish", "team/node", cid, "--expect", cid]).options
        .expect,
    ).toBe(cid);
    expect(
      parse(["template", "rm", "node", "--expect", cid]).options.expect,
    ).toBe(cid);
  });
  describe("template publication sources", { tags: ["unit"] }, () => {
    it("accepts explicit manifest directories, self-contained CARs and exact CIDs without executing project scripts", async () => {
      const base = resolve(".test-work");
      await mkdir(base, { recursive: true });
      const directory = await mkdtemp(join(base, "templates-source-"));
      const store = IpfsStore.fromClient({
        block: { get: () => Promise.reject(new Error("not found")) },
      });
      const encode = (value: unknown) =>
        new TextEncoder().encode(JSON.stringify(value));
      const definition = {
        version: 1,
        root: "project",
        render: { suffix: ".liquid" },
        parameters: {
          name: { type: "string", required: true },
          description: { type: "string", default: "" },
          enabled: { type: "boolean", default: false },
        },
      };
      const files = new Map([
        [
          ".bundle.yaml",
          encode({
            title: "Test Template",
            description: "Explicit metadata",
            entry: "template.yaml",
            type: ".bundle-type.yaml",
          }),
        ],
        [".bundle-type.yaml", encode(templateSchema)],
        ["template.yaml", encode(definition)],
        [
          "package.json",
          encode({ scripts: { build: "this must never execute" } }),
        ],
      ]);
      try {
        const source = join(directory, "source");
        await mkdir(source);
        for (const [name, data] of files)
          await writeFile(join(source, name), data);
        const content = await templatePublicationSource(source, store);
        expect(await inspectTemplate(store, content)).toMatchObject({
          title: "Test Template",
          description: "Explicit metadata",
          definition,
          parameters: definition.parameters,
        });
        expect(await templatePublicationSource(content, store)).toBe(content);
        const encoded = await encodeBundleCar(memoryTree(files));
        try {
          const parts = [];
          for await (const part of streamChunks(encoded.stream))
            parts.push(part);
          const car = join(directory, "template.car");
          await writeFile(car, Buffer.concat(parts));
          expect(await templatePublicationSource(car, store)).toBe(content);
          const rootCid = CID.parse(content);
          await writeFile(
            car,
            schemaCar(
              [rootCid],
              [{ cid: rootCid, bytes: await store.block.get(content) }],
            ),
          );
          await expect(templatePublicationSource(car, store)).rejects.toThrow();
        } finally {
          await encoded.close();
        }
        await expect(
          templatePublicationSource("ipab://work/templates/node", store),
        ).rejects.toThrow("does not accept URIs");
        await expect(
          templatePublicationSource("https://example.test/template.car", store),
        ).rejects.toThrow("does not accept URIs");
        await expect(
          templatePublicationSource(join(source, "template.yaml"), store),
        ).rejects.toThrow("Template SOURCE");
        const plain = join(directory, "plain");
        await mkdir(plain);
        await writeFile(join(plain, "package.json"), "{}");
        await expect(templatePublicationSource(plain, store)).rejects.toThrow();
      } finally {
        await store.close();
        await rm(directory, { recursive: true, force: true });
      }
    });
  });
  it("rejects multiple targets, misplaced globals, unsafe Names and incomplete writes before state access", () => {
    for (const args of [
      ["--swarm", "work", "--swarm", "work", "templates", "list"],
      ["templates", "list", "--swarm", "work"],
      ["templates", "list", "--json"],
      ["--force", "templates", "list"],
      ["templates", "list", "--force", "--no-force"],
      ["templates", "set", "node", cid, "--force"],
      ["templates", "remove", "node"],
      ["templates", "remove", "node", "--expect", "not-a-cid"],
      ["templates", "set", "node", cid, cid],
      ["templates", "show", "one", "two"],
      ...[
        "",
        "../node",
        "/node",
        "x//y",
        "x\\y",
        "ipab:///node",
        "builtin:template.node",
        "x".repeat(257),
      ].map((name) => ["templates", "show", name]),
    ])
      expect(() => parse(args), args.join(" ")).toThrow();
  });

  it("uses inline DOM confirmation instead of native modals in open-app template", async () => {
    const webMainPath = fileURLToPath(
      new URL(
        "../../../templates/open-app/project/src/web/main.ts",
        import.meta.url,
      ),
    );
    const prebuildPath = fileURLToPath(
      new URL(
        "../../../templates/open-app/project/scripts/ipab-prebuild.mjs",
        import.meta.url,
      ),
    );
    const [webMain, prebuild] = await Promise.all([
      readFile(webMainPath, "utf8"),
      readFile(prebuildPath, "utf8"),
    ]);
    for (const source of [webMain, prebuild]) {
      expect(source).not.toMatch(/\bwindow\.(confirm|alert|prompt)\s*\(/);
      expect(source).not.toMatch(/\b(?:confirm|alert|prompt)\s*\(/);
    }
    expect(prebuild).toContain('id="confirm-bar"');
    expect(prebuild).toContain('id="confirm-accept-btn"');
    expect(prebuild).toContain('id="confirm-cancel-btn"');
    expect(webMain).toContain("#confirm-bar");
    expect(webMain).toContain("Overwrite Remote");
    expect(webMain).toContain("Close Anyway");
  });
});
