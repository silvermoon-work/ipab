import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdir,
  readFile,
  writeFile,
  rename,
  symlink,
  realpath,
} from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { parse, stringify } from "yaml";
import { CID } from "multiformats/cid";
import { CarWriter } from "@ipld/car/writer";
import { encodeBundleCar, memoryTree } from "@ipab/bundle-builder";
import { encodeSchema } from "@ipab/bundle";
import { initApp } from "../src/app-authoring.js";
import { appTemplate, renderTemplate } from "../src/app-templates.js";
import {
  buildBundle,
  inspectBundle,
  readCar,
  scaffoldFiles,
} from "../src/authoring.js";
import {
  builtinTemplateSchema,
  templateDefinition,
  templateParameters,
  templateSchema,
  templateBuiltinAlias,
} from "../src/template-definition.js";
import { HostError } from "../src/host-error.js";
import {
  seedTemplateNames,
  seedTemplateSource,
  templateSource,
} from "../src/template-source.js";
import { object } from "../src/errors.js";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { State } from "../src/state.js";
import { builtinContent } from "../src/builtins.js";
import * as swarm from "../src/swarm.js";
import { cli, fixture } from "./helpers.js";

const encode = (value: string) => new TextEncoder().encode(value);
const definition = {
  version: 1,
  root: "project",
  render: { suffix: ".liquid" },
  parameters: {
    name: { type: "string", required: true },
    description: { type: "string", default: "" },
  },
};
const tree = (
  files: readonly (readonly [string, string | Uint8Array])[],
  entry: unknown = definition,
) =>
  memoryTree(
    new Map([
      [
        ".bundle.yaml",
        encode(
          stringify({
            title: "Template",
            entry: "template.yaml",
            type: ".bundle-type.yaml",
          }),
        ),
      ],
      [".bundle-type.yaml", encode(stringify(templateSchema))],
      ["template.yaml", encode(stringify(entry))],
      ...files.map(
        ([path, bytes]) =>
          [
            `project/${path}`,
            typeof bytes === "string" ? encode(bytes) : bytes,
          ] as const,
      ),
    ]),
  );

describe("Data-only Template Bundles", { tags: ["release-e2e"] }, () => {
  let work: Awaited<ReturnType<typeof fixture>>;
  beforeEach(async () => {
    work = await fixture();
    const configuration = join(work.root, "store.json");
    await writeFile(configuration, JSON.stringify(work.store.configuration));
    vi.stubEnv("TASK_CONTENT_CONFIG", configuration);
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await work.cleanup();
  });
  it(
    "TC-01: compiles rendered Open App server and browser against current workspace declarations",
    { timeout: 40_000 },
    async () => {
      const source = fileURLToPath(
        new URL("../../../templates/open-app/", import.meta.url),
      );
      const rendered = await appTemplate(source, "native-template", {
        parameters: ["openSdkDependency=0.1.0-rc.5"],
      });
      const project = join(work.root, "native-template");
      await scaffoldFiles(project, rendered.files);
      const workspace = fileURLToPath(new URL("../../../", import.meta.url));
      const openSdkDir = dirname(
        fileURLToPath(import.meta.resolve("@ipab/open-sdk/package.json")),
      );
      await mkdir(join(project, "node_modules", "@ipab"), { recursive: true });
      await symlink(
        await realpath(openSdkDir),
        join(project, "node_modules", "@ipab", "open-sdk"),
        "junction",
      );
      for (const parts of [["typescript"], ["zod"], ["@types", "node"]]) {
        const dependency = join("node_modules", ...parts);
        await mkdir(dirname(join(project, dependency)), { recursive: true });
        await symlink(
          await realpath(join(workspace, dependency)),
          join(project, dependency),
          "junction",
        );
      }
      const compiled = await promisify(execFile)(
        process.execPath,
        ["scripts/typecheck.mjs"],
        {
          cwd: project,
          timeout: 30_000,
          windowsHide: true,
        },
      ).catch((error: unknown) => {
        if (error instanceof Error && "stdout" in error) {
          throw new Error(`${error.message}\n${String(error.stdout)}`, {
            cause: error,
          });
        }
        throw error;
      });
      expect(compiled.stderr).toBe("");
    },
  );
  it("uses an existing relative template directory offline instead of treating it as a Swarm selector", async () => {
    const directory = join(work.root, "local-template");
    await scaffoldFiles(
      directory,
      new Map([
        [
          ".bundle.yaml",
          stringify({
            title: "Local template",
            entry: "template.yaml",
            type: ".bundle-type.yaml",
          }),
        ],
        [".bundle-type.yaml", stringify(templateSchema)],
        ["template.yaml", stringify(definition)],
        ["project/hello.txt", "offline"],
      ]),
    );
    await promisify(execFile)(
      process.execPath,
      [
        fileURLToPath(new URL("../dist/main.js", import.meta.url)),
        "--state-dir",
        work.stateDir,
        "template",
        "render",
        "local-template",
        "demo",
      ],
      { cwd: work.root, windowsHide: true },
    );
    expect(await readFile(join(work.root, "demo", "hello.txt"), "utf8")).toBe(
      "offline",
    );
  });
  it("delivers the official Web App as the same extensible Bundle through directory, CAR and CID", async () => {
    const source = fileURLToPath(
      new URL("../../../templates/web-app/", import.meta.url),
    );
    const entry = fileURLToPath(import.meta.resolve("@ipab/web-app-sdk"));
    const parameters = [
      `webAppDependency=file:${dirname(dirname(entry)).replaceAll("\\", "/")}`,
      'description=Plain <text> with "quotes"',
    ];
    const built = await buildBundle(source, {
      output: join(work.root, "web-template.car"),
    });
    const expected = await appTemplate(source, "web-demo", { parameters });
    expect(expected.cid).toBe(built.cid);
    const local = await appTemplate(source, "web-demo", { parameters });
    const car = await appTemplate(built.output, "web-demo", { parameters });
    const loaded = await readCar(built.output, {});
    const remote = await appTemplate(built.cid, "web-demo", {
      parameters,
      resolveCid: loaded.resolveCid,
    });
    expect(local).toEqual(expected);
    expect(car).toEqual(expected);
    expect(remote).toEqual(expected);
    expect(
      JSON.parse(String(expected.files.get("package.json"))),
    ).toMatchObject({
      description: 'Plain <text> with "quotes"',
      scripts: {
        build:
          "node scripts/prepare.mjs && ipab bundle assemble dist/prepared-app --output dist/app.car --replace",
        "ipab-prebuild": "node scripts/ipab-prebuild.mjs",
      },
    });
    const defaultWeb = await appTemplate(built.output, "web-demo", {});
    expect(
      JSON.parse(String(defaultWeb.files.get("package.json"))),
    ).toMatchObject({
      dependencies: { "@ipab/web-app-sdk": "0.1.0-rc.2" },
      devDependencies: { "@ipab/cli": "0.2.0-rc.1" },
    });
    const framework = object(
      JSON.parse(
        await readFile(
          fileURLToPath(import.meta.resolve("@ipab/web-app-sdk/package.json")),
          "utf8",
        ),
      ) as unknown,
      "Framework package",
    );
    const builtin = await appTemplate(source, "web-demo", {
      parameters: [`webAppDependency=${String(framework.version)}`],
    });
    expect(
      JSON.parse(String(builtin.files.get("package.json"))) as unknown,
    ).toMatchObject({
      dependencies: { "@ipab/web-app-sdk": framework.version },
    });
    expect(expected.files.has("ipab.yaml")).toBe(true);
    expect(expected.files.has("template.yaml")).toBe(false);
    expect(expected.files.has(".bundle.yaml")).toBe(true);
  });
  it("ships all builtin templates as deterministic CARs identical to their source directories", async () => {
    const parametersByTemplate: Record<
      (typeof seedTemplateNames)[number],
      readonly string[]
    > = {
      node: [],
      "web-app": ["webAppDependency=0.1.0-rc.0"],
      "mcp-app": ["mcpAppsSdkDependency=0.1.0-rc.0"],
      "open-app": ["openSdkDependency=0.1.0-rc.2"],
    };
    expect(seedTemplateNames).toEqual([
      "node",
      "web-app",
      "mcp-app",
      "open-app",
    ]);
    for (const selector of seedTemplateNames) {
      const source = fileURLToPath(
        new URL(`../../../templates/${selector}/`, import.meta.url),
      );
      const bundled = await seedTemplateSource(selector);
      const local = await templateSource(source, {});
      const rebuilt = await encodeBundleCar(local.tree);
      try {
        expect(bundled.cid).toBe(local.cid);
        const bytes = new Uint8Array(
          await new Response(rebuilt.stream).arrayBuffer(),
        );
        expect(
          await readFile(
            new URL(
              `../dist/builtins/template.${selector}.car`,
              import.meta.url,
            ),
          ),
        ).toEqual(Buffer.from(bytes));
        const parameters = parametersByTemplate[selector];
        const rendered = await renderTemplate(bundled.tree, "offline-demo", {
          parameters,
        });
        expect(rendered).toEqual(
          await renderTemplate(local.tree, "offline-demo", { parameters }),
        );
        const ipabYaml = rendered.get("ipab.yaml");
        const ipabYamlText =
          typeof ipabYaml === "string"
            ? ipabYaml
            : new TextDecoder("utf-8", { fatal: true }).decode(ipabYaml);
        expect(ipabYamlText, selector).not.toContain("ipab build");
        expect(ipabYamlText, selector).not.toContain("--with-source");
        expect(ipabYamlText, selector).not.toContain("--without-source");
      } finally {
        await rebuilt.close();
      }
    }
  });
  async function bundle(
    entry: unknown = definition,
    file = "{{ name | json }}\n",
  ) {
    const root = join(work.root, "template");
    await mkdir(join(root, "project", "src"), { recursive: true });
    await writeFile(
      join(root, ".bundle.yaml"),
      stringify({
        title: "Template",
        entry: "template.yaml",
        type: ".bundle-type.yaml",
      }),
    );
    await writeFile(join(root, ".bundle-type.yaml"), stringify(templateSchema));
    await writeFile(join(root, "template.yaml"), stringify(entry));
    await writeFile(join(root, "project", "package.json.liquid"), file);
    await writeFile(
      join(root, "project", "src", "main.ts"),
      "console.log('unchanged');\r\n",
    );
    await writeFile(
      join(root, "project", ".hidden"),
      new Uint8Array([0, 255, 128]),
    );
    return root;
  }
  it("has one dedicated complete schema identity and creates an explicit Node template offline", async () => {
    expect(
      (await builtinTemplateSchema()).cid.equals(
        (await encodeSchema(templateSchema)).cid,
      ),
    ).toBe(true);
    const project = join(work.root, "node");
    const created = await initApp("demo", project, {
      template: fileURLToPath(
        new URL("../../../templates/node/", import.meta.url),
      ),
      parameters: ['description=<tag> "quoted"'],
    });
    expect(CID.parse(created.templateCid).version).toBe(1);
    expect(
      JSON.parse(await readFile(join(project, "package.json"), "utf8")),
    ).toMatchObject({
      name: "demo",
      description: '<tag> "quoted"',
      private: true,
    });
    expect(await readFile(join(project, "ipab.yaml"), "utf8")).toContain(
      "src/main.ts",
    );
    expect(created.files).not.toContain("template.yaml");
    expect(created.kind).toBe("project-init");
    expect(created).not.toHaveProperty("schemaCid");
    expect((await inspectBundle(templateBuiltinAlias)).type).toEqual(
      templateSchema,
    );
  });
  it("renders a Template with a moved entry through directory, CAR and CID consumers", async () => {
    const source = await bundle();
    await mkdir(join(source, "metadata"));
    await rename(
      join(source, "template.yaml"),
      join(source, "metadata", "template.yaml"),
    );
    await writeFile(
      join(source, ".bundle.yaml"),
      stringify({
        title: "Moved template",
        entry: "metadata/template.yaml",
        type: ".bundle-type.yaml",
      }),
    );
    const built = await buildBundle(source);
    const car = await readCar(built.output, {});
    for (const reference of [source, built.output, built.cid]) {
      const rendered = await appTemplate(reference, "moved", {
        resolveCid: car.resolveCid,
      });
      expect(rendered.files.get("package.json")).toBe('"moved"\n');
    }
  });
  it("keeps packaged seeds out of runtime builtin apps and rejects removed builtin references", async () => {
    const builtins = await builtinContent();
    expect(Object.keys(builtins)).toEqual(["blocks"]);
    expect(builtins.blocks.size).toBe(2);
    const offlineEnv = { IPAB_STORE_GATEWAY: "http://127.0.0.1:1" };
    for (const args of [
      ["fs", "get", "builtin:skill.ipab", "--json"],
      ["bundle", "inspect", "builtin:skill.ipab", "--json"],
    ])
      expect(
        (await cli(work.stateDir, args, { env: offlineEnv })).code,
      ).not.toBe(0);
    const inspected = await cli(
      work.stateDir,
      ["bundle", "inspect", "builtin:template.web-app", "--json"],
      { env: offlineEnv },
    );
    expect(inspected.code).not.toBe(0);
    const project = join(work.root, "builtin-web");
    const created = await cli(
      work.stateDir,
      [
        "template",
        "render",
        "builtin:template.web-app",
        "builtin-web",
        "-o",
        project,
        "--json",
      ],
      { env: offlineEnv },
    );
    expect(created.code).not.toBe(0);
    const reopened = new State(work.stateDir);
    expect(reopened.holds()).toEqual([]);
    reopened.close();
  });
  it("loads identical local, single-root CAR and CID templates with binary and dotfile preservation", async () => {
    const source = await bundle();
    const built = await buildBundle(source);
    const car = await readCar(built.output, {});
    const loaded = await templateSource(source, {});
    expect(loaded.cid).toBe(built.cid);
    for (const selector of [source, built.output, built.cid]) {
      const selected = await appTemplate(selector, "demo", {
        resolveCid: car.resolveCid,
      });
      expect(selected.cid).toBe(built.cid);
      expect(selected.files.get("package.json")).toBe('"demo"\n');
      expect(selected.files.get(".hidden")).toEqual(
        new Uint8Array([0, 255, 128]),
      );
      expect(selected.files.get("src/main.ts")).toEqual(
        encode("console.log('unchanged');\r\n"),
      );
    }
    const created = await initApp("demo", join(work.root, "rendered"), {
      template: built.output,
    });
    expect(created.templateCid).toBe(built.cid);
    expect(await readFile(join(created.directory, ".hidden"))).toEqual(
      Buffer.from([0, 255, 128]),
    );
  });
  it("initializes non-App content through directories, CARs, CIDs and named pins without npm name semantics", async () => {
    const source = join(work.root, "markdown-template");
    await scaffoldFiles(
      source,
      new Map([
        [
          ".bundle.yaml",
          stringify({
            title: "Template",
            entry: "template.yaml",
            type: ".bundle-type.yaml",
          }),
        ],
        [".bundle-type.yaml", stringify(templateSchema)],
        ["template.yaml", stringify(definition)],
        [
          "project/.bundle.yaml",
          stringify({
            title: "Markdown document",
            entry: "README.md",
            type: ".bundle-type.yaml",
          }),
        ],
        [
          "project/.bundle-type.yaml",
          stringify({ contentType: "text/markdown" }),
        ],
        ["project/README.md.liquid", "# {{ name }}\n{{ description }}\n"],
      ]),
    );
    const built = await buildBundle(source);
    const imported = await cli(work.stateDir, [
      "bundle",
      "import",
      built.output,
    ]);
    expect(imported.code, imported.err).toBe(0);
    for (const [index, selector] of [
      source,
      built.output,
      built.cid,
      built.cid,
    ].entries()) {
      const target = join(work.root, `document-${index}`);
      const created = await cli(work.stateDir, [
        "template",
        "render",
        selector,
        "My Document",
        "-o",
        target,
        "--description",
        "Plain content",
        "--json",
      ]);
      expect(created.code, created.err).toBe(0);
      expect(JSON.parse(created.out) as unknown).toMatchObject({
        kind: "project-init",
        name: "My Document",
        directory: target,
        templateCid: built.cid,
        files: [".bundle-type.yaml", ".bundle.yaml", "README.md"],
      });
      expect(JSON.parse(created.out) as unknown).not.toHaveProperty(
        "schemaCid",
      );
      expect(await readFile(join(target, "README.md"), "utf8")).toBe(
        "# My Document\nPlain content\n",
      );
      expect(created.err).toContain("Next: ipab bundle build");
      expect(created.err).not.toContain("install");
      const content = await cli(work.stateDir, [
        "bundle",
        "build",
        target,
        "--no-import",
      ]);
      expect(content.code, content.err).toBe(0);
      const inspected = await inspectBundle(target);
      expect(inspected.validation.entry).toEqual({
        status: "schema-absent",
        contentType: "text/markdown",
      });
    }
    const human = await cli(work.stateDir, [
      "template",
      "render",
      source,
      "Other Document",
      "-o",
      join(work.root, "human-document"),
    ]);
    expect(human.code, human.err).toBe(0);
    expect(human.out).toContain(`Template CID: ${built.cid}`);
    expect(human.out).toBe(
      `Created project: ${join(work.root, "human-document")}\nTemplate CID: ${built.cid}`,
    );
    expect(human.out).not.toContain("Schema CID");
  });
  it("resolves fixed template CIDs and provides repeatable parameters without local aliases", async () => {
    const source = await bundle();
    const built = await buildBundle(source);
    expect(
      (await cli(work.stateDir, ["bundle", "import", built.output])).code,
    ).toBe(0);
    const selected = await cli(work.stateDir, [
      "template",
      "render",
      built.cid,
      "demo",
      "-o",
      join(work.root, "cli"),
      "--param",
      "description=hello",
      "--json",
    ]);
    expect(selected.code, selected.err).toBe(0);
    expect(JSON.parse(selected.out)).toMatchObject({ templateCid: built.cid });
    const duplicateDescription = await cli(work.stateDir, [
      "template",
      "render",
      built.cid,
      "duplicate",
      "-o",
      join(work.root, "duplicate"),
      "--description",
      "one",
      "--param",
      "description=two",
    ]);
    expect(duplicateDescription.code).not.toBe(0);
    expect(duplicateDescription.err).toContain("Duplicate template parameter");
    const pending = await cli(work.stateDir, [
      "template",
      "render",
      "pending-template",
      "demo",
      "-o",
      join(work.root, "pending"),
    ]);
    expect(pending.code).toBe(1);
    expect(pending.err).toContain(
      'Template Name "ipab/templates/pending-template" was not found',
    );
    expect(
      (
        await cli(work.stateDir, [
          "template",
          "render",
          "node",
          "demo",
          "--param",
          "invalid",
        ])
      ).code,
    ).toBe(2);
  });
  it("resolves explicit nested selectors through the selected Swarm and propagates missing Meta without fallback", async () => {
    const source = await bundle();
    const built = await buildBundle(source);
    expect(
      (await cli(work.stateDir, ["bundle", "import", built.output])).code,
    ).toBe(0);
    const url = "https://pointer.example/v1/1111111111111111/2222222222222222";
    const resolve = vi
      .spyOn(swarm, "resolveTemplateSelector")
      .mockResolvedValue(built.cid);
    try {
      const uri = "ipab://work/custom/templates/node";
      const reference = vi
        .spyOn(swarm, "resolveReference")
        .mockResolvedValueOnce({ cid: built.cid, targetCid: built.cid });
      try {
        const fromUri = await cli(work.stateDir, [
          "template",
          "render",
          uri,
          "uri-app",
          "-o",
          join(work.root, "uri-app"),
          "--json",
        ]);
        expect(fromUri.code, fromUri.err).toBe(0);
        expect(JSON.parse(fromUri.out)).toMatchObject({
          kind: "project-init",
          templateCid: built.cid,
        });
        expect(reference).toHaveBeenCalledWith(
          expect.anything(),
          uri,
          LOCAL_SWARM_URL,
          expect.any(Function),
          false,
          "local-first",
        );
      } finally {
        reference.mockRestore();
      }
      for (const [index, selector] of ["node", "team/custom"].entries()) {
        const target = join(work.root, `swarm-init-${index}`);
        const created = await cli(work.stateDir, [
          "template",
          "render",
          selector,
          "demo",
          "-o",
          target,
          "--swarm",
          url,
          "--refresh",
          "--json",
        ]);
        expect(created.code, created.err).toBe(0);
        expect(JSON.parse(created.out)).toMatchObject({
          templateCid: built.cid,
        });
        expect(resolve).toHaveBeenLastCalledWith(
          expect.objectContaining({ forceRefresh: true }),
          selector,
          url,
        );
      }
      resolve.mockRejectedValue(
        new Error('Swarm Meta Name "ipab" is missing.'),
      );
      const target = join(work.root, "no-fallback");
      const missing = await cli(work.stateDir, [
        "template",
        "render",
        "node",
        "demo",
        "-o",
        target,
        "--swarm",
        url,
      ]);
      expect(missing.code).toBe(1);
      expect(missing.err).toContain('Meta Name "ipab" is missing');
      await expect(readFile(join(target, "package.json"))).rejects.toThrow();
    } finally {
      resolve.mockRestore();
    }
    expect(
      (await cli(work.stateDir, ["template", "render", "--help"])).out,
    ).toContain("--param");
  });
  it("rejects wrong Bundle types, missing Store and incomplete CAR without writing output", async () => {
    const source = await bundle();
    await writeFile(
      join(source, ".bundle-type.yaml"),
      stringify({
        ...templateSchema,
        schema: { ...templateSchema.schema, title: "Other type" },
      }),
    );
    await expect(appTemplate(source, "demo", {})).rejects.toThrow(
      "exact builtin",
    );
    const built = await buildBundle(source);
    await expect(appTemplate(built.output, "demo", {})).rejects.toThrow(
      "exact builtin",
    );
    const incomplete = join(work.root, "incomplete.car");
    const { writer, out } = CarWriter.create([CID.parse(built.cid)]);
    const drained = (async () => {
      const chunks: Uint8Array[] = [];
      for await (const bytes of out) chunks.push(bytes);
      return Buffer.concat(chunks);
    })();
    await writer.close();
    await writeFile(incomplete, await drained);
    await expect(appTemplate(incomplete, "demo", {})).rejects.toThrow();
    await expect(templateSource(built.cid, {})).rejects.toThrow(
      "configured Store",
    );
    await expect(
      templateSource(join(work.root, "file.txt"), {}),
    ).rejects.toThrow();
    await expect(appTemplate("unknown", "demo", {})).rejects.toThrow(
      "Unknown template",
    );
  });
});

describe("Template rendering", { tags: ["unit"] }, () => {
  it.each([
    { selector: "node" as const, parameters: [], expectedCli: "0.2.0-rc.1" },
    {
      selector: "web-app" as const,
      parameters: ["webAppDependency=0.1.0-rc.2"],
      expectedCli: "0.2.0-rc.1",
    },
    {
      selector: "mcp-app" as const,
      parameters: ["mcpAppsSdkDependency=0.1.0-rc.2"],
      expectedCli: "0.2.0-rc.1",
    },
    {
      selector: "open-app" as const,
      parameters: ["openSdkDependency=0.1.0-rc.5"],
      expectedCli: "0.2.0-rc.1",
    },
  ])(
    "renders a $selector project with its local build tools and only esbuild install scripts approved",
    async ({ selector, parameters, expectedCli }) => {
      const source = await templateSource(
        fileURLToPath(
          new URL(`../../../templates/${selector}/`, import.meta.url),
        ),
        {},
      );
      const files = await renderTemplate(source.tree, "template-demo", {
        parameters,
      });
      expect(JSON.parse(String(files.get("package.json")))).toMatchObject({
        packageManager: "pnpm@12.29.0",
        devDependencies: {
          "@ipab/cli": expectedCli,
          esbuild: "0.28.2",
        },
      });
      const workspace = files.get("pnpm-workspace.yaml");
      const configuration =
        typeof workspace === "string"
          ? workspace
          : new TextDecoder().decode(workspace);
      expect(parse(configuration)).toEqual({
        allowBuilds: { esbuild: true },
      });
    },
  );
  it("renders all 4 official templates with zero extra --param flags, synced SDK defaults, README.md, node22.20 target, and public ipab bin", async () => {
    const sdkVersions = JSON.parse(
      await readFile(
        fileURLToPath(
          new URL("../template-sdk-versions.json", import.meta.url),
        ),
        "utf8",
      ),
    ) as Record<string, string>;
    const cliPkg = JSON.parse(
      await readFile(
        fileURLToPath(new URL("../package.json", import.meta.url)),
        "utf8",
      ),
    ) as { version: string };

    for (const selector of seedTemplateNames) {
      const readme = await readFile(
        fileURLToPath(
          new URL(`../../../templates/${selector}/README.md`, import.meta.url),
        ),
        "utf8",
      );
      expect(readme).toContain(`ipab template render ${selector}`);

      const seed = await seedTemplateSource(selector);
      const rendered = await renderTemplate(seed.tree, `${selector}-demo`, {});
      const pkg = JSON.parse(String(rendered.get("package.json"))) as {
        name: string;
        scripts: Record<string, string>;
        dependencies?: Record<string, string>;
        devDependencies: Record<string, string>;
      };
      expect(pkg.name).toBe(`${selector}-demo`);
      expect(pkg.devDependencies["@ipab/cli"]).toBe(cliPkg.version);
      expect(pkg.scripts.build).toBe(
        "node scripts/prepare.mjs && ipab bundle assemble dist/prepared-app --output dist/app.car --replace",
      );
      expect(pkg.scripts.build).not.toContain("dist/main.js");

      if (selector === "web-app") {
        expect(pkg.dependencies?.["@ipab/web-app-sdk"]).toBe(
          sdkVersions["@ipab/web-app-sdk"],
        );
        const rawPrebuild = rendered.get("scripts/ipab-prebuild.mjs");
        const prebuild =
          typeof rawPrebuild === "string"
            ? rawPrebuild
            : new TextDecoder().decode(rawPrebuild);
        expect(prebuild).toContain('target: "node22.20"');
      } else if (selector === "mcp-app") {
        expect(pkg.dependencies?.["@ipab/mcp-apps-sdk"]).toBe(
          sdkVersions["@ipab/mcp-apps-sdk"],
        );
      } else if (selector === "open-app") {
        expect(pkg.dependencies?.["@ipab/open-sdk"]).toBe(
          sdkVersions["@ipab/open-sdk"],
        );
      }
    }

    const mcpSeed = await seedTemplateSource("mcp-app");
    const mcpFiles = await renderTemplate(mcpSeed.tree, "mcp-demo", {
      parameters: [
        "mcpAppsSdkDependency=0.1.0-rc.2",
        "cliDependency=0.1.0-rc.23",
        "description=Zero-port MCP App",
      ],
    });
    expect(JSON.parse(String(mcpFiles.get("package.json")))).toMatchObject({
      name: "mcp-demo",
      description: "Zero-port MCP App",
      dependencies: {
        "@ipab/mcp-apps-sdk": "0.1.0-rc.2",
      },
      devDependencies: {
        "@ipab/cli": "0.1.0-rc.23",
      },
    });
    expect(mcpFiles.has("ipab.yaml")).toBe(true);
    expect(mcpFiles.has("src/server/main.ts")).toBe(true);
    expect(mcpFiles.has("src/web/main.ts")).toBe(true);

    const openSeed = await seedTemplateSource("open-app");
    const openFiles = await renderTemplate(openSeed.tree, "open-demo", {
      parameters: [
        "openSdkDependency=0.1.0-rc.5",
        "cliDependency=0.1.0-rc.23",
        "description=Editable Open App",
      ],
    });
    expect(JSON.parse(String(openFiles.get("package.json")))).toMatchObject({
      name: "open-demo",
      description: "Editable Open App",
      dependencies: {
        "@ipab/open-sdk": "0.1.0-rc.5",
      },
      devDependencies: {
        "@ipab/cli": "0.1.0-rc.23",
      },
    });
    expect(openFiles.has("ipab.yaml")).toBe(true);
    expect(openFiles.has("schemas/document.json")).toBe(true);
    expect(openFiles.has("src/server/app.ts")).toBe(true);
    expect(openFiles.has("src/server/main.ts")).toBe(true);
    expect(openFiles.has("src/web/main.ts")).toBe(true);
  });
  it("renders real Liquid conditions, loops, filters and JSON without HTML escaping", async () => {
    const entry = {
      ...definition,
      parameters: {
        ...definition.parameters,
        enabled: { type: "boolean", required: true },
        items: { type: "json", default: ["a", "b"] },
        count: { type: "number", default: 2 },
      },
    };
    const files = await renderTemplate(
      tree(
        [
          [
            "readme.liquid",
            "{% assign title = name | upcase %}{% if enabled %}{{ title }}<tag>{% for item in items %}[{{ item }}]{% endfor %}{{ count | plus: 1 }}{% endif %}{{ description | json }}",
          ],
        ],
        entry,
      ),
      "demo",
      { parameters: ["enabled=true", 'description=a"b'] },
    );
    expect(files.get("readme")).toBe('DEMO<tag>[a][b]3"a\\"b"');
    expect(
      templateParameters(templateDefinition(encode(stringify(entry))), "demo", [
        "enabled=false",
        "items=[1,2]",
        "count=4",
      ]),
    ).toMatchObject({ enabled: false, items: [1, 2], count: 4 });
  });
  it("rejects invalid definitions, unknown, duplicate, missing and wrong-typed parameters", () => {
    const parse = (value: unknown) =>
      templateDefinition(encode(stringify(value)));
    for (const entry of [
      { ...definition, version: 2 },
      { ...definition, root: "../project" },
      { ...definition, hooks: {} },
      { ...definition, render: { suffix: ".liquid", escape: true } },
      {
        ...definition,
        parameters: {
          name: { type: "string" },
          description: definition.parameters.description,
        },
      },
      {
        ...definition,
        parameters: { ...definition.parameters, bad: { type: "function" } },
      },
      {
        ...definition,
        parameters: {
          ...definition.parameters,
          bad: { type: "number", default: "no" },
        },
      },
      {
        ...definition,
        parameters: {
          ...definition.parameters,
          constructor: { type: "string" },
        },
      },
    ]) {
      let caught: unknown;
      try {
        parse(entry);
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(HostError);
      expect(caught).toMatchObject({
        exitCode: 1,
        code: "OPERATION_FAILED",
        phase: "state",
      });
    }
    const parsed = parse({
      ...definition,
      parameters: {
        ...definition.parameters,
        flag: { type: "boolean", required: true },
      },
    });
    expect(
      templateParameters(parsed, "demo", ["flag=true", "description=ok"]),
    ).toEqual({ name: "demo", description: "ok", flag: true });

    const invalidCases: Array<[readonly string[], string]> = [
      [[], "Missing template parameter: flag."],
      [["unknown=x"], "Unknown template parameter: unknown."],
      [["name=x"], "Duplicate template parameter: name."],
      [["__proto__=1"], "Invalid template parameter name: __proto__."],
      [["constructor=1"], "Invalid template parameter name: constructor."],
      [["prototype=1"], "Invalid template parameter name: prototype."],
      [["flag=x"], "Template parameter flag requires valid JSON (boolean)."],
      [["flag=1"], "Template parameter flag must be boolean."],
      [["flag=true", "flag=false"], "Duplicate template parameter: flag."],
      [["bad"], "--param requires KEY=VALUE."],
      [["=1"], "--param requires KEY=VALUE."],
      [
        ["flag=true", `description=${"a".repeat(65536)}`],
        "Template parameters exceed 64 KiB.",
      ],
      [
        ["flag=true", "description=x", "description=y"],
        "Duplicate template parameter: description.",
      ],
    ];
    for (const [inputs, expectedMessage] of invalidCases) {
      let caught: unknown;
      try {
        templateParameters(parsed, "demo", inputs);
      } catch (error) {
        caught = error;
      }
      expect(caught, JSON.stringify(inputs)).toBeInstanceOf(HostError);
      expect(caught, JSON.stringify(inputs)).toMatchObject({
        exitCode: 2,
        code: "INVALID_ARGUMENT",
        phase: "arguments",
      });
      expect((caught as HostError).message).toContain(expectedMessage);
    }
    expect(() => templateParameters(parsed, "a".repeat(65537), [])).toThrow(
      expect.objectContaining({
        exitCode: 2,
        code: "INVALID_ARGUMENT",
        phase: "arguments",
      }),
    );

    const json = parse({
      ...definition,
      parameters: { ...definition.parameters, data: { type: "json" } },
    });
    expect(
      templateParameters(json, "demo", ['data={"ok":true,"n":1}']),
    ).toMatchObject({ data: { ok: true, n: 1 } });
    let unsafeJsonError: unknown;
    try {
      templateParameters(json, "demo", ['data={"__proto__":{}}']);
    } catch (error) {
      unsafeJsonError = error;
    }
    expect(unsafeJsonError).toBeInstanceOf(HostError);
    expect(unsafeJsonError).toMatchObject({
      exitCode: 2,
      code: "INVALID_ARGUMENT",
      phase: "arguments",
    });
    expect((unsafeJsonError as HostError).message).toContain("Unsafe");

    let deepJsonError: unknown;
    try {
      templateParameters(json, "demo", [
        `data=${"[".repeat(34)}0${"]".repeat(34)}`,
      ]);
    } catch (error) {
      deepJsonError = error;
    }
    expect(deepJsonError).toBeInstanceOf(HostError);
    expect(deepJsonError).toMatchObject({
      exitCode: 2,
      code: "INVALID_ARGUMENT",
      phase: "arguments",
    });
    expect((deepJsonError as HostError).message).toContain("deep");
    expect(templateParameters(json, "demo")).toMatchObject({ data: null });
  });
  it("rejects IO tags, unsupported filters, unknown variables, malformed Liquid and invalid UTF8", async () => {
    for (const text of [
      "{% include '../secret' %}",
      "{% render 'other' %}",
      "{% layout 'page' %}",
      "{{ name | unknown }}",
      "{{ unknown }}",
      "{% if name %}",
      "{% tablerow x in (1..2) %}{% endtablerow %}",
      "{% liquid\ninclude 'other'\n%}",
    ])
      await expect(
        renderTemplate(tree([["file.liquid", text]]), "demo", {}),
      ).rejects.toThrow();
    await expect(
      renderTemplate(
        tree([["file.liquid", new Uint8Array([255])]]),
        "demo",
        {},
      ),
    ).rejects.toThrow();
  });
  it("validates output paths and case-insensitive suffix/ancestor collisions before writing", async () => {
    for (const files of [
      [
        ["file", ""],
        ["FILE.liquid", ""],
      ],
      [
        ["dir.liquid", ""],
        ["dir/child", ""],
      ],
      [[".git/config", ""]],
      [["dist/file", ""]],
      [["node_modules/file", ""]],
      [["CON.txt", ""]],
      [[".liquid", ""]],
      [["file. .liquid", ""]],
    ] as const)
      await expect(renderTemplate(tree(files), "demo", {})).rejects.toThrow();
    await expect(renderTemplate(tree([]), "demo", {})).rejects.toThrow();
  });
  it("bounds input, path, rendering and parameter resource use and honours cancellation", async () => {
    await expect(
      renderTemplate(
        tree([["big", new Uint8Array(1024 * 1024 + 1)]]),
        "demo",
        {},
      ),
    ).rejects.toThrow();
    await expect(
      renderTemplate(
        tree(Array.from({ length: 257 }, (_, i) => [`file${i}`, ""] as const)),
        "demo",
        {},
      ),
    ).rejects.toThrow("256");
    await expect(
      renderTemplate(
        tree([
          ["file.liquid", "{% for x in (1..100000) %}{{ x }}{% endfor %}"],
        ]),
        "demo",
        {},
      ),
    ).rejects.toThrow();
    await expect(
      renderTemplate(
        tree(
          Array.from(
            { length: 9 },
            (_, i) => [`file${i}`, new Uint8Array(1024 * 1024)] as const,
          ),
        ),
        "demo",
        {},
      ),
    ).rejects.toThrow("8 MiB");
    await expect(
      renderTemplate(tree([[`${"dir/".repeat(34)}file`, ""]]), "demo", {}),
    ).rejects.toThrow("depth");
    await expect(
      renderTemplate(
        tree([
          [
            "file.liquid",
            "{% for x in (1..100) %}{{ description }}{% endfor %}",
          ],
        ]),
        "demo",
        { parameters: [`description=${"a".repeat(64000)}`] },
      ),
    ).rejects.toThrow("1 MiB");
    expect(() =>
      templateParameters(
        templateDefinition(encode(stringify(definition))),
        "a".repeat(65537),
      ),
    ).toThrow("64 KiB");
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    await expect(
      appTemplate("node", "demo", { signal: controller.signal }),
    ).rejects.toThrow("cancelled");
    const active = new AbortController();
    setImmediate(() => {
      active.abort(new Error("cancelled during rendering"));
    });
    await expect(
      renderTemplate(
        tree([
          ["file.liquid", "{% for x in (1..100000) %}{{ x }}{% endfor %}"],
        ]),
        "demo",
        { signal: active.signal },
      ),
    ).rejects.toThrow("cancelled during rendering");
  });
});
