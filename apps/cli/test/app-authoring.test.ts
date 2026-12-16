import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdir,
  readFile,
  readdir,
  symlink,
  writeFile,
  unlink,
} from "node:fs/promises";
import * as filesystem from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { join, resolve } from "node:path";
import { encodeSchema, openBundle, parseData } from "@ipab/bundle";
import { stringify } from "yaml";
import { buildApp, prepareApp } from "../src/app-authoring.js";
import { appSchema, appSchemaCid } from "../src/space.js";
import { appDescription, schemaAlias } from "../src/app-definition.js";
import { object } from "../src/errors.js";
import { cli, fixture } from "./helpers.js";
import { logFiles } from "../src/logs.js";
import { State } from "../src/state.js";
import { readCar } from "../src/authoring.js";
import { templateSchema } from "../src/template-definition.js";
import {
  appData,
  initApp,
  loadCar,
  nodeTemplate,
  projectToolBuild,
  projectTools,
  result,
} from "./app-authoring-helpers.js";

vi.mock("node:fs/promises", async () => {
  const original = await vi.importActual<typeof filesystem>("node:fs/promises");
  return { ...original, lstat: vi.fn(original.lstat) };
});

describe("App-first authoring", { tags: ["release-e2e"] }, () => {
  let work: Awaited<ReturnType<typeof fixture>>;
  let project: string;
  let buildSignal: AbortSignal;
  let buildLifetime: AbortController;
  beforeEach(async ({ signal }) => {
    buildLifetime = new AbortController();
    buildSignal = AbortSignal.any([signal, buildLifetime.signal]);
    work = await fixture(buildSignal);
    const config = join(work.root, "store.json");
    await writeFile(config, JSON.stringify(work.store.configuration));
    vi.stubEnv("TASK_CONTENT_CONFIG", config);
    project = join(work.root, "hello");
  });
  afterEach(async () => {
    buildLifetime.abort();
    vi.mocked(filesystem.lstat).mockReset();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await work.cleanup();
  });
  it("preserves compiler filesystem failures and locale validation causes", async () => {
    await initApp("hello", project);
    const original = (
      await vi.importActual<typeof filesystem>("node:fs/promises")
    ).lstat;
    const failure = Object.assign(new Error("Compiler access denied"), {
      code: "EACCES",
    });
    vi.mocked(filesystem.lstat).mockImplementation((path) =>
      path === join(project, "node_modules", "typescript", "bin", "tsc")
        ? Promise.reject(failure)
        : original(path),
    );
    await expect(buildApp(project)).rejects.toBe(failure);
    const cause = new RangeError("locale failure");
    vi.spyOn(Intl, "getCanonicalLocales").mockImplementationOnce(() => {
      throw cause;
    });
    expect(() =>
      appDescription({
        ...appData,
        i18n: { en: { name: "Translated App" } },
      }),
    ).toThrow(expect.objectContaining({ cause }));
  });
  it(
    "discovers root help, validates syntax and scaffolds without installing or overwriting",
    { timeout: 20_000 },
    async () => {
      for (const name of ["template render", "bundle assemble"]) {
        const response = await cli(work.stateDir, [...name.split(" "), "-h"]);
        expect(response.code).toBe(0);
        expect(response.out).toContain(`ipab ${name}`);
      }
      for (const args of [
        ["init"],
        ["template", "render"],
        ["template", "render", "node"],
        ["template", "render", "node", "hello", "one", "two"],
        ["bundle", "assemble", "one", "two"],
        ["bundle", "assemble", "--schema-only"],
        ["template", "render", "node", "hello", "--replace"],
        ["bundle", "assemble", "-o", "-"],
        ["bundle", "assemble", "--with-source", "--without-source"],
        ["bundle", "build", "example", "--with-source"],
      ])
        expect((await cli(work.stateDir, args)).code).toBe(2);
      const response = await cli(
        work.stateDir,
        ["template", "render", nodeTemplate, "hello", "-o", project, "--json"],
        { env: { IPAB_STORE_GATEWAY: "http://127.0.0.1:1" } },
      );
      expect(response.code, response.err).toBe(0);
      expect(result(response.out)).toMatchObject({
        kind: "project-init",
        directory: project,
      });
      expect(result(response.out)).not.toHaveProperty("schemaCid");
      const pkg = object(
        JSON.parse(
          await readFile(join(project, "package.json"), "utf8"),
        ) as unknown,
        "package",
      );
      expect(pkg).toMatchObject({
        name: "hello",
        private: true,
        scripts: {
          build:
            "node scripts/prepare.mjs && node node_modules/@ipab/cli/dist/main.js bundle assemble dist/prepared-app --output dist/app.car --replace",
          "prepare-app": "node scripts/prepare.mjs",
          typecheck: "tsc --noEmit",
        },
        devDependencies: { typescript: "6.0.3", "@types/node": "26.6.6" },
      });
      expect(await readdir(project)).not.toContain("node_modules");
      expect(await readdir(project)).toContain(".bundle.yaml");
      const template = await readFile(join(project, "ipab.yaml"), "utf8");
      expect(parseData(Buffer.from(template), "application/yaml")).toEqual({
        entry: "src/main.ts",
        resources: [],
        supportedSchemas: [],
        build: { includeSource: true },
        app: { name: "hello", version: "0.0.0", description: "" },
      });
      for (const capability of [
        "assets/icon.png",
        "resources/assets/icon.png",
        "schemas/note.json",
        "NOT bare JSON Schema",
        "# i18n:",
        "#     name:",
        "#     description:",
        "# author:",
        "# license:",
      ])
        expect(template).toContain(capability);
      expect(await readdir(project)).not.toContain("ipab.json");
      expect(await readdir(project)).not.toContain("assets");
      expect(await readdir(project)).not.toContain("schemas");
      const defaultInit = await promisify(execFile)(
        process.execPath,
        [
          resolve("dist", "main.js"),
          "--state-dir",
          work.stateDir,
          "template",
          "render",
          nodeTemplate,
          "default-app",
          "--json",
        ],
        { cwd: work.root },
      );
      expect(result(defaultInit.stdout).directory).toBe(
        join(work.root, "default-app"),
      );
      expect(await initApp("hello", project).catch(String)).toContain(
        "not empty",
      );
      const literalName = join(work.root, "literal-name");
      await initApp("Literal Name", literalName);
      expect(
        JSON.parse(await readFile(join(literalName, "package.json"), "utf8")),
      ).toHaveProperty("name", "Literal Name");
      const missing = await cli(work.stateDir, ["bundle", "assemble", project]);
      expect(missing.code).toBe(1);
      expect(missing.err).toContain("Legacy App build configuration");
      await expect(prepareApp(project)).rejects.toThrow(
        "Project-local TypeScript is missing",
      );
      expect(await readdir(project)).not.toContain("dist");
    },
  );
  it("resolves the full builtin definition offline while keeping generic commands compilation-free", async () => {
    const response = await cli(
      work.stateDir,
      ["bundle", "inspect", "builtin://schema/node-app.v1", "--json"],
      { env: { IPAB_STORE_GATEWAY: "http://127.0.0.1:1" } },
    );
    expect(response.code, response.err).toBe(0);
    expect(result(response.out).schemaCid).toBe(appSchemaCid.toString());
    expect((await encodeSchema(appSchema)).cid.toString()).toBe(
      appSchemaCid.toString(),
    );
    expect(
      (
        await cli(work.stateDir, [
          "bundle",
          "inspect",
          "builtin://schema/node-app.v1",
        ])
      ).code,
    ).toBe(0);
    expect(await readdir(work.root)).not.toContain("hello");
  });
  it("resolves the exact builtin type offline, rejects non-App targets on the default local Swarm, and never executes the type", async () => {
    const registered = await cli(
      work.stateDir,
      [
        "binding",
        "set",
        "builtin://schema/node-app.v1",
        appSchemaCid.toString(),
        "--json",
      ],
      { env: { IPAB_STORE_GATEWAY: "http://127.0.0.1:1" } },
    );
    expect(registered.code).toBe(1);
    expect(registered.err).toContain(
      "Bundle root must be a UnixFS directory CID",
    );
    expect(schemaAlias("builtin://schema/node-app.v1")).toBe(
      appSchemaCid.toString(),
    );
    expect(schemaAlias(appSchemaCid.toString())).toBe(appSchemaCid.toString());
    expect(() => schemaAlias("builtin://schema/unknown")).toThrow(
      "Unknown builtin",
    );
    expect(
      (await cli(work.stateDir, ["exec", "builtin://schema/node-app.v1"])).code,
    ).toBe(2);
    expect(appDescription(appData)).toEqual(appData);
  });
  it("runs real strict tsc and bundles a dependency into a self-contained CAR, selecting only explicit resources", async () => {
    await initApp("hello", project);
    await unlink(join(project, "ipab.yaml"));
    await projectTools(project);
    const dependency = join(project, "node_modules", "example-dependency");
    await mkdir(dependency);
    await writeFile(
      join(dependency, "package.json"),
      JSON.stringify({
        name: "example-dependency",
        main: "index.cjs",
        types: "index.d.ts",
      }),
    );
    await writeFile(
      join(dependency, "index.cjs"),
      'exports.greeting = "Bundled dependency";\n',
    );
    await writeFile(
      join(dependency, "index.d.ts"),
      "export const greeting: string;\n",
    );
    await writeFile(
      join(project, "src", "main.ts"),
      'import { greeting } from "example-dependency";\nimport { basename } from "node:path";\nconsole.log(greeting, basename("hello"));\n',
    );
    await mkdir(join(project, "assets"));
    await writeFile(
      join(project, "assets", "message.txt"),
      "Selected resource",
    );
    await writeFile(
      join(project, "assets", "unselected.txt"),
      "Do not package",
    );
    await writeFile(join(project, ".env"), "SECRET=not-for-bundling");
    await writeFile(
      join(project, "ipab.json"),
      JSON.stringify({
        entry: "src/main.ts",
        resources: ["assets/message.txt"],
        app: {
          name: "Example App",
          version: "1.0.0",
          license: "MIT",
          icon: "resources/assets/message.txt",
          i18n: { en: { name: "Example App" } },
        },
      }),
    );
    const response = await projectToolBuild(work.stateDir, project);
    expect(response.code, response.err).toBe(0);
    expect(result(response.out)).toMatchObject({
      kind: "app-bundle",
      imported: true,
      schemaCid: appSchemaCid.toString(),
      output: join(project, "dist", "app.car"),
    });
    const bundle = await loadCar(join(project, "dist", "app.car"));
    expect(bundle.schemaKey).toBe(appSchemaCid.toString());
    expect(
      JSON.parse(
        await new Response(await bundle.readFile("app.json")).text(),
      ) as unknown,
    ).toMatchObject({
      name: "Example App",
      version: "1.0.0",
      description: "",
      license: "MIT",
      icon: "resources/assets/message.txt",
    });
    const description = object(
      JSON.parse(
        await new Response(await bundle.readFile("app.json")).text(),
      ) as unknown,
      "metadata",
    );
    expect(description).not.toHaveProperty("supportedSchemas");
    const sourceResult = object(result(response.out).source, "source result");
    expect(sourceResult.output).toBe(join(project, "dist", "app.source.car"));
    expect(description.source).toEqual({ cid: sourceResult.cid });
    const sourceBundle = await loadCar(String(sourceResult.output));
    expect(sourceBundle.cid.toString()).toBe(sourceResult.cid);
    expect(
      await new Response(await sourceBundle.readFile("src/main.ts")).text(),
    ).toContain('from "example-dependency"');
    expect(
      await new Response(
        await sourceBundle.readFile("assets/unselected.txt"),
      ).text(),
    ).toBe("Do not package");
    for (const path of [
      ".env",
      "node_modules/example-dependency/index.cjs",
      "dist/app.car",
    ])
      await expect(sourceBundle.readFile(path)).rejects.toThrow();
    const appCar = await readCar(join(project, "dist", "app.car"), {});
    const embedded = await openBundle(sourceBundle.cid, {
      resolveCid: appCar.resolveCid,
    });
    const embeddedSource = await new Response(
      await embedded.readFile("src/main.ts"),
    ).text();
    expect(embeddedSource).toBe(
      await readFile(join(project, "src", "main.ts"), "utf8"),
    );
    expect(
      await new Response(await bundle.readFile("source/src/main.ts")).text(),
    ).toBe(embeddedSource);
    const downloaded = join(work.root, "downloaded-source");
    const got = await cli(work.stateDir, [
      "fs",
      "get",
      String(sourceResult.cid),
      "-o",
      downloaded,
    ]);
    expect(got.code, got.err).toBe(0);
    expect(await readFile(join(downloaded, "src", "main.ts"), "utf8")).toBe(
      embeddedSource,
    );
    await expect(
      bundle.readFile("resources/supported-schemas.car"),
    ).rejects.toThrow();
    const source = await new Response(
      await bundle.readFile("resources/app.cjs"),
    ).text();
    expect(source).toContain("Bundled dependency");
    expect(source).not.toContain('require("example-dependency")');
    const run = await promisify(execFile)(
      process.execPath,
      ["--eval", source],
      { cwd: work.root },
    );
    expect(run.stdout.trim()).toBe("Bundled dependency hello");
    expect(
      await new Response(
        await bundle.readFile("resources/assets/message.txt"),
      ).text(),
    ).toBe("Selected resource");
    for (const path of [
      "src/main.ts",
      ".env",
      "node_modules/example-dependency/index.cjs",
      "resources/assets/unselected.txt",
    ])
      await expect(bundle.readFile(path)).rejects.toThrow();
  }, 60_000);
  it("executes a built App by exact CID repeatedly without pinning", async () => {
    await initApp("hello", project);
    await projectTools(project);
    const response = await projectToolBuild(work.stateDir, project);
    expect(response.code, response.err).toBe(0);
    const storeConfig = join(work.root, "store.json");
    expect(work.store.pins()).toEqual([]);
    const cid = String(result(response.out).cid);
    const executed = await work.subprocess(
      ["--state-dir", work.stateDir, "exec", "--wait", "--log", cid],
      storeConfig,
    );
    expect(executed.code, executed.stderr).toBe(0);
    const again = await work.subprocess(
      ["--state-dir", work.stateDir, "exec", "--wait", "--log", cid],
      storeConfig,
    );
    expect(again.code, again.stderr).toBe(0);
    const state = new State(work.stateDir);
    try {
      const runs = state.runs();
      expect(runs).toHaveLength(2);
      expect(runs.every((run) => run.appCid === cid)).toBe(true);
      for (const run of runs) {
        const logs = await logFiles(work.stateDir, run.id);
        expect((await readFile(logs.stdout!, "utf8")).trim()).toBe(
          "Hello from your IPAB App.",
        );
      }
    } finally {
      state.close();
    }
  }, 60_000);
  it(
    "rebuilds deterministic CARs from cwd and preserves outputs after typecheck failure",
    { tags: ["release-e2e"], timeout: 60_000 },
    async () => {
      await initApp("hello", project);
      await projectTools(project);
      const response = await projectToolBuild(work.stateDir, project);
      expect(response.code, response.err).toBe(0);
      const firstCar = await readFile(join(project, "dist", "app.car"));
      const storeConfig = join(work.root, "store.json");
      expect((await projectToolBuild(work.stateDir, project)).code).toBe(1);
      await prepareApp(project, { replace: true });
      await writeFile(join(project, "dist", "app.car"), "previous output");
      const defaultBuild = await promisify(execFile)(
        process.execPath,
        [
          resolve("dist", "main.js"),
          "--state-dir",
          work.stateDir,
          "bundle",
          "assemble",
          "dist/prepared-app",
          "--output",
          "dist/app.car",
          "--replace",
          "--no-import",
          "--json",
        ],
        {
          cwd: project,
          env: { ...process.env, IPAB_STORE_GATEWAY: "http://127.0.0.1:1" },
        },
      );
      expect(result(defaultBuild.stdout)).toMatchObject({
        output: join(project, "dist", "app.car"),
        cid: result(response.out).cid,
        imported: false,
      });
      expect(await readFile(join(project, "dist", "app.car"))).toEqual(
        firstCar,
      );
      const imported = await work.subprocess(
        [
          "--state-dir",
          work.stateDir,
          "bundle",
          "import",
          join(project, "dist", "app.car"),
          "--json",
        ],
        storeConfig,
      );
      expect(imported.code, imported.stderr).toBe(0);
      expect(result(imported.stdout.toString()).cid).toBe(
        result(response.out).cid,
      );
      await writeFile(
        join(project, "src", "main.ts"),
        'const invalid: number = "not a number";\n',
      );
      const failed = await projectToolBuild(work.stateDir, project, {
        replace: true,
      });
      expect(failed.code).toBe(1);
      expect(failed.err).toContain("typecheck failed");
      expect(await readFile(join(project, "dist", "app.car"))).toEqual(
        firstCar,
      );
      expect(
        (await readdir(project)).filter((name) =>
          name.startsWith(".ipab-app-"),
        ),
      ).toEqual([]);
    },
  );
  it("rejects unsafe config/output and cleans only fresh owned staging after bundle failure", async () => {
    await initApp("hello", project);
    await unlink(join(project, "ipab.yaml"));
    await projectTools(project);
    await mkdir(join(project, ".ipab-app-stale"));
    await writeFile(join(project, ".ipab-app-stale", "app.cjs"), "Old program");
    const set = async (
      entry: unknown = "src/main.ts",
      resources: unknown = [],
      extra = {},
    ) =>
      writeFile(
        join(project, "ipab.json"),
        JSON.stringify({ entry, resources, ...extra }),
      );
    for (const [entry, resources, extra] of [
      ["src/main.ts", [], { hooks: "not allowed" }],
      ["main.js", [], {}],
      ["src/main.ts", [1], {}],
      ["src/main.ts", ["../secret"], {}],
      ["src/main.ts", ["src/main.ts"], {}],
      ["src/main.ts", ["assets/.env"], {}],
      ["src/main.ts", ["assets/a", "assets/a"], {}],
    ] as const) {
      await set(entry, resources, extra);
      await expect(buildApp(project)).rejects.toThrow();
    }
    await set();
    for (const app of [
      { entry: "resources/other.cjs" },
      { supportedSchemas: "resources/custom.car" },
      { source: { cid: appSchemaCid.toString() } },
      { icon: "resources/assets/missing.svg" },
      { profile: "ipab.node.v1" },
    ]) {
      await set("src/main.ts", [], { app });
      await expect(buildApp(project)).rejects.toThrow();
    }
    await set();
    for (const output of [
      join(project, "src", "main.ts"),
      join(project, "src", "source.car"),
      join(project, "ipab.json"),
    ])
      await expect(
        buildApp(project, { output, replace: true }),
      ).rejects.toThrow("source");
    await set("src/main.ts", ["assets/missing.txt"]);
    await expect(buildApp(project)).rejects.toThrow();
    expect(
      (await readdir(project)).filter((name) => name.startsWith(".ipab-app-")),
    ).toEqual([".ipab-app-stale"]);
    await set();
    await writeFile(
      join(project, "src", "main.ts"),
      "await Promise.resolve();\nexport {};\n",
    );
    await expect(buildApp(project)).rejects.toThrow("Top-level await");
    expect(
      (await readdir(project)).filter((name) => name.startsWith(".ipab-app-")),
    ).toEqual([".ipab-app-stale"]);
    await expect(buildApp(join(project, "package.json"))).rejects.toThrow(
      "directory",
    );
    await expect(buildApp(resolve(work.root, "missing"))).rejects.toThrow();
  }, 60_000);
  it("rejects ambiguous or invalid data configs and unsafe, missing or symlinked Schema sources", async () => {
    await initApp("hello", project);
    const configPath = join(project, "ipab.yaml");
    const selected = {
      entry: "src/main.ts",
      resources: [],
      supportedSchemas: [],
      app: {},
    };
    await writeFile(join(project, "ipab.json"), JSON.stringify(selected));
    await expect(buildApp(project)).rejects.toThrow("exactly one");
    await unlink(join(project, "ipab.json"));
    for (const source of [
      "entry: src/main.ts\nentry: src/main.ts\nresources: []\n",
      "entry: src/main.ts\nresources: []\nsupportedSchemas: invalid\n",
      "entry: src/main.ts\nresources: []\nhooks: execute\n",
      "!!js/function 'function() {}'",
      "entry: src/main.ts\nresources: []\n---\nentry: src/main.ts\n",
    ]) {
      await writeFile(configPath, source);
      await expect(buildApp(project)).rejects.toThrow();
    }
    for (const supportedSchemas of [
      [1],
      ["../note.json"],
      ["assets/note.json"],
      ["schemas/.hidden.json"],
      ["schemas/folder/.hidden/note.json"],
      ["schemas/note.yaml"],
      ["schemas/*.json"],
      ["schemas/note.json", "schemas/note.json"],
      ["schemas/missing.json"],
    ]) {
      await writeFile(configPath, stringify({ ...selected, supportedSchemas }));
      await expect(buildApp(project)).rejects.toThrow();
    }
    await mkdir(join(project, "schemas"));
    await mkdir(join(project, "schemas", "directory.json"));
    await writeFile(
      configPath,
      stringify({ ...selected, supportedSchemas: ["schemas/directory.json"] }),
    );
    await expect(buildApp(project)).rejects.toThrow();
    const target = join(work.root, "outside.json");
    await writeFile(target, "{}");
    await symlink(target, join(project, "schemas", "link.json"), "file");
    await writeFile(
      configPath,
      stringify({ ...selected, supportedSchemas: ["schemas/link.json"] }),
    );
    await expect(buildApp(project)).rejects.toThrow("Symlinks");
    for (const app of [
      { supportedSchemas: "resources/custom.car" },
      { entry: "resources/custom.cjs" },
    ]) {
      await writeFile(configPath, stringify({ ...selected, app }));
      await expect(buildApp(project)).rejects.toThrow("override");
    }
    await unlink(configPath);
    await expect(buildApp(project)).rejects.toThrow("missing");
  });
  it("requires the selected entry to be typechecked and refuses dynamic runtime dependencies", async () => {
    await initApp("hello", project);
    await projectTools(project);
    await writeFile(join(project, "src", "other.ts"), "export {};\n");
    const configPath = join(project, "tsconfig.json");
    const config = object(
      JSON.parse(await readFile(configPath, "utf8")) as unknown,
      "tsconfig",
    );
    await writeFile(
      configPath,
      JSON.stringify({ ...config, include: ["src/other.ts"] }),
    );
    await expect(buildApp(project)).rejects.toThrow("not included");
    await writeFile(configPath, JSON.stringify(config));
    await writeFile(
      join(project, "src", "main.ts"),
      "require(process.argv[2]);\n",
    );
    await expect(buildApp(project)).rejects.toThrow("will not be bundled");
    expect(
      (await readdir(project)).filter((name) => name.startsWith(".ipab-app-")),
    ).toEqual([]);
    const alias = join(project, "dist");
    await symlink(
      join(project, "src"),
      alias,
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(buildApp(project, { replace: true })).rejects.toThrow(
      "symbolic links",
    );
  }, 60_000);
  it("extends init with explicit data-only local templates and preserves binary files", async () => {
    const template = join(work.root, "template");
    await mkdir(join(template, "project", "assets"), { recursive: true });
    const definition = {
      version: 1,
      files: [
        { source: "package.txt", target: "package.json", render: true },
        { source: "config.json", target: "ipab.json" },
        { source: "image.bin", target: "assets/image.bin" },
      ],
    };
    await writeFile(
      join(template, ".bundle.yaml"),
      stringify({
        title: "Custom template",
        entry: "template.yaml",
        type: ".bundle-type.yaml",
      }),
    );
    await writeFile(
      join(template, ".bundle-type.yaml"),
      stringify(templateSchema),
    );
    await writeFile(
      join(template, "template.yaml"),
      stringify({
        version: 1,
        root: "project",
        render: { suffix: ".liquid" },
        parameters: {
          name: { type: "string", required: true },
          description: { type: "string", default: "" },
        },
      }),
    );
    await writeFile(
      join(template, "project", "package.json.liquid"),
      '{"name":"{{name}}","private":true}',
    );
    await writeFile(
      join(template, "project", "ipab.json"),
      '{"entry":"src/main.ts","resources":[]}',
    );
    await writeFile(
      join(template, "project", "assets", "image.bin"),
      new Uint8Array([0, 255, 128]),
    );
    const created = await cli(work.stateDir, [
      "template",
      "render",
      template,
      "custom",
      "-o",
      project,
      "--json",
    ]);
    expect(created.code, created.err).toBe(0);
    expect(result(created.out).template).toBe(template);
    expect(
      JSON.parse(await readFile(join(project, "package.json"), "utf8")),
    ).toMatchObject({ name: "custom" });
    expect(await readFile(join(project, "assets", "image.bin"))).toEqual(
      Buffer.from([0, 255, 128]),
    );
    expect(
      (await cli(work.stateDir, ["template", "render", "unknown", "unknown"]))
        .err,
    ).toContain('Template Name "ipab/templates/unknown" was not found');
    const legacy = join(work.root, "legacy-template");
    await mkdir(legacy);
    await writeFile(
      join(legacy, "ipab-template.json"),
      JSON.stringify(definition),
    );
    await writeFile(
      join(legacy, "package.txt"),
      '{"name":"{{name}}","private":true}',
    );
    await writeFile(
      join(legacy, "config.json"),
      '{"entry":"src/main.ts","resources":[]}',
    );
    await writeFile(join(legacy, "image.bin"), new Uint8Array([0, 255, 128]));
    const legacyProject = join(work.root, "legacy-project");
    const mapped = await initApp("legacy", legacyProject, { template: legacy });
    expect(mapped.templateCid).toBeNull();
    const legacyCli = await cli(work.stateDir, [
      "template",
      "render",
      legacy,
      "legacy-cli",
      "-o",
      join(work.root, "legacy-cli"),
      "--json",
    ]);
    expect(legacyCli.code, legacyCli.err).toBe(0);
    expect(result(legacyCli.out)).toMatchObject({
      kind: "project-init",
      name: "legacy-cli",
      templateCid: null,
    });
    expect(
      JSON.parse(await readFile(join(legacyProject, "package.json"), "utf8")),
    ).toMatchObject({ name: "legacy" });
    expect(await readFile(join(legacyProject, "assets", "image.bin"))).toEqual(
      Buffer.from([0, 255, 128]),
    );
    await expect(
      initApp("invalid", join(work.root, "invalid"), {
        template: legacy,
        parameters: ["description=unused"],
      }),
    ).rejects.toThrow("--param requires a Template Bundle");
    for (const manifest of [
      "name: Old profile\nentry: {path: template.yaml, contentType: application/yaml}\n",
      "title: Incomplete\nentry: template.yaml\ntype: .bundle-type.yaml\n",
    ]) {
      await writeFile(join(legacy, ".bundle.yaml"), manifest);
      await expect(
        initApp("invalid", join(work.root, "invalid"), { template: legacy }),
      ).rejects.toThrow();
    }
    await unlink(join(legacy, ".bundle.yaml"));
    for (const files of [
      [{ source: "../outside", target: "package.json" }],
      [{ source: "package.txt", target: "../outside" }],
      [{ source: "package.txt", target: "node_modules/foo" }],
      [
        { source: "package.txt", target: "package.json" },
        { source: "config.json", target: "PACKAGE.JSON" },
      ],
      [
        { source: "package.txt", target: "package.json" },
        { source: "config.json", target: "package.json/child" },
      ],
      [{ source: "package.txt", target: "package.json", unknown: true }],
      [{ source: "package.txt", target: "package.json", render: "true" }],
      [{ source: "package.txt", target: "package.json" }],
    ]) {
      await writeFile(
        join(legacy, "ipab-template.json"),
        JSON.stringify({ version: 1, files }),
      );
      await expect(
        initApp("invalid", join(work.root, "invalid"), { template: legacy }),
      ).rejects.toThrow();
    }
    await writeFile(
      join(legacy, "ipab-template.json"),
      JSON.stringify(definition),
    );
    await writeFile(join(legacy, "package.txt"), "{{unknown}}");
    await expect(
      initApp("invalid", join(work.root, "invalid"), { template: legacy }),
    ).rejects.toThrow("Unknown template variable");
    await writeFile(
      join(template, "project", "package.json.liquid"),
      "{{unknown}}",
    );
    await expect(
      initApp("invalid", join(work.root, "invalid"), { template }),
    ).rejects.toThrow("undefined variable");
  });
  it(
    "includes or strips the source DAG according to the project default and explicit overrides",
    { tags: ["release-e2e"], timeout: 60_000 },
    async () => {
      await initApp("hello", project);
      await projectTools(project);
      await writeFile(
        join(project, "ipab.yaml"),
        stringify({
          entry: "src/main.ts",
          resources: [],
          build: { includeSource: false },
        }),
      );
      const disabled = await projectToolBuild(work.stateDir, project, {
        noImport: true,
      });
      expect(disabled.code, disabled.err).toBe(0);
      expect(result(disabled.out)).not.toHaveProperty("source");
      const withoutBytes = await readFile(join(project, "dist", "app.car"));
      expect(await readdir(join(project, "dist"))).toEqual(["app.car"]);
      const included = await projectToolBuild(work.stateDir, project, {
        includeSource: true,
        replace: true,
        noImport: true,
      });
      expect(included.code, included.err).toBe(0);
      const includedSource = object(result(included.out).source, "source");
      expect(includedSource).toMatchObject({
        output: join(project, "dist", "app.source.car"),
      });
      const sourceBytes = await readFile(String(includedSource.output));
      await writeFile(
        join(project, "ipab.yaml"),
        stringify({
          entry: "src/main.ts",
          resources: [],
          build: { includeSource: true },
        }),
      );
      const excluded = await projectToolBuild(work.stateDir, project, {
        includeSource: false,
        replace: true,
        noImport: true,
      });
      expect(excluded.code, excluded.err).toBe(0);
      expect(result(excluded.out)).not.toHaveProperty("source");
      const stripped = await readCar(join(project, "dist", "app.car"), {});
      expect(stripped.blocks.has(String(includedSource.cid))).toBe(false);
      const strippedApp = await openBundle(stripped.root, {
        resolveCid: stripped.resolveCid,
      });
      await expect(
        strippedApp.readFile("source/src/main.ts"),
      ).rejects.toThrow();
      expect(
        await new Response(await strippedApp.readFile("app.json")).json(),
      ).not.toHaveProperty("source");
      expect(await readFile(join(project, "dist", "app.car"))).toEqual(
        withoutBytes,
      );
      expect(await readFile(String(includedSource.output))).toEqual(
        sourceBytes,
      );
      await writeFile(join(project, ".gitignore"), "src/main.ts\n");
      await expect(buildApp(project, { replace: true })).rejects.toThrow(
        "excluded from source",
      );
      expect(await readFile(join(project, "dist", "app.car"))).toEqual(
        withoutBytes,
      );
    },
  );
});
