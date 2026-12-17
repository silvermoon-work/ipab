import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cp,
  mkdir,
  readFile,
  readdir,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { dirname, join, resolve } from "node:path";
import { CarBlockIterator } from "@ipld/car/iterator";
import { encodeSchema } from "@ipab/bundle";
import { parse, stringify } from "yaml";
import { appSchemaCid } from "../src/app-definition.js";
import {
  readAppSessionDeclaration,
  sessionResourcePath,
} from "../src/app-session.js";
import { readSupportedSchemas } from "../src/supported-schemas.js";
import { buildApp, prepareApp } from "../src/app-authoring.js";
import { object } from "../src/errors.js";
import { cli, fixture } from "./helpers.js";
import { buildChain, projectBuild } from "../src/app-prebuild.js";
import {
  dualEntryProject,
  initHookProject,
  initApp,
  loadCar,
  projectToolBuild,
  projectTools,
  result,
} from "./app-authoring-helpers.js";

const require = createRequire(import.meta.url);

describe("App-first authoring prebuild", { tags: ["release-e2e"] }, () => {
  let work: Awaited<ReturnType<typeof fixture>>;
  let project: string;
  let buildSignal: AbortSignal;
  let buildLifetime: AbortController;
  let pendingBuild: ReturnType<typeof buildApp> | undefined;
  async function buildProject(options: Parameters<typeof buildApp>[1] = {}) {
    const pending = buildApp(project, { ...options, signal: buildSignal });
    pendingBuild = pending;
    try {
      return await pending;
    } finally {
      pendingBuild = undefined;
    }
  }
  beforeEach(async ({ signal }) => {
    buildLifetime = new AbortController();
    buildSignal = AbortSignal.any([signal, buildLifetime.signal]);
    pendingBuild = undefined;
    work = await fixture(buildSignal);
    const config = join(work.root, "store.json");
    await writeFile(config, JSON.stringify(work.store.configuration));
    vi.stubEnv("TASK_CONTENT_CONFIG", config);
    project = join(work.root, "hello");
  });
  afterEach(async () => {
    buildLifetime.abort();
    if (pendingBuild) await Promise.allSettled([pendingBuild]);
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await work.cleanup();
  });

  it(
    "generates canonical singleton metadata independently of embed capabilities",
    { timeout: 30_000 },
    async () => {
      await dualEntryProject(project, buildSignal);
      await mkdir(join(project, "dist"), { recursive: true });
      const configPath = join(project, "ipab.yaml");
      const config = object(
        parse(await readFile(configPath, "utf8")) as unknown,
        "config",
      );
      await writeFile(
        configPath,
        stringify({
          ...config,
          session: { singleton: true },
          capabilities: ["session.embed"],
        }),
      );
      const prepared = await prepareApp(project, {
        includeSource: false,
        replace: true,
        signal: buildSignal,
      });
      const path = join(prepared.directory, sessionResourcePath);
      expect(await readFile(path, "utf8")).toBe(
        '{"version":1,"singleton":true}\n',
      );
      expect(
        await readAppSessionDeclaration({
          files: [sessionResourcePath],
          readFile: () =>
            readFile(path).then((value) => new Response(value).body!),
        }),
      ).toBe(true);
      expect(
        await readFile(
          join(prepared.directory, "resources/ipab-capabilities.v1.json"),
          "utf8",
        ),
      ).toBe('{"version":1,"capabilities":["session.embed"]}\n');
      await writeFile(
        configPath,
        stringify({
          ...config,
          session: { singleton: true },
          resources: ["ipab-session.v1.json"],
        }),
      );
      await expect(
        prepareApp(project, {
          includeSource: false,
          replace: true,
          signal: buildSignal,
        }),
      ).rejects.toThrow(/conflicts/);
    },
  );

  it.each(["node", "ipab-prebuild"])(
    "builds the exact optional embed declaration with %s",
    { timeout: 90_000 },
    async (strategy) => {
      const prebuilt = strategy === "ipab-prebuild";
      if (prebuilt) await dualEntryProject(project, buildSignal);
      else await initHookProject(project, buildSignal);
      await mkdir(join(project, "dist"), { recursive: true });
      const configPath = join(project, "ipab.yaml");
      const config = object(
        parse(await readFile(configPath, "utf8")) as unknown,
        "config",
      );
      const path = "resources/ipab-capabilities.v1.json";
      const build = async (overrides: Record<string, unknown>) => {
        await writeFile(configPath, stringify({ ...config, ...overrides }));
        const prepared = await prepareApp(project, {
          includeSource: false,
          replace: true,
          signal: buildSignal,
        });
        const output = join(project, "dist", "app.car");
        const response = await cli(work.stateDir, [
          "bundle",
          "assemble",
          prepared.directory,
          "--output",
          output,
          "--replace",
          "--no-import",
        ]);
        expect(response.code, response.err).toBe(0);
        const assembled = await loadCar(output);
        const source = join(work.root, assembled.cid.toString());
        await cp(prepared.directory, source, {
          recursive: true,
          filter: (file) => !file.endsWith("ipab.build.yaml"),
        });
        const built = await cli(work.stateDir, [
          "bundle",
          "build",
          source,
          "--output",
          output,
          "--replace",
          "--no-import",
        ]);
        expect(built.code, built.err).toBe(0);
        const bundle = await loadCar(output);
        expect(bundle.cid.toString()).toBe(assembled.cid.toString());
        return bundle;
      };
      const baseline = await build({});
      const empty = await build({ capabilities: [] });
      expect(empty.cid.toString()).toBe(baseline.cid.toString());
      expect(empty.files).not.toContain(path);
      const requested = await build({ capabilities: ["session.embed"] });
      expect(requested.files).toEqual([...baseline.files, path].sort());
      expect(requested.schemaKey).toBe(appSchemaCid.toString());
      const contents = async (bundle: typeof requested, name: string) =>
        Buffer.from(
          await new Response(await bundle.readFile(name)).arrayBuffer(),
        );
      expect(await contents(requested, path)).toEqual(
        Buffer.from('{"version":1,"capabilities":["session.embed"]}\n'),
      );
      for (const file of baseline.files)
        expect(await contents(requested, file)).toEqual(
          await contents(baseline, file),
        );
      if (!prebuilt) return;
      const name = "ipab-capabilities.v1.json";
      const script = join(project, "compile.cjs");
      await writeFile(
        script,
        `${await readFile(script, "utf8")}\nwriteFileSync(join(out, "${name}"),"legacy");`,
      );
      const legacy = await build({ resources: [name] });
      expect((await contents(legacy, path)).toString()).toBe("legacy");
    },
  );

  it("rejects invalid and nested declarations and resource root conflicts before prebuild", async () => {
    await dualEntryProject(project, buildSignal);
    const configPath = join(project, "ipab.yaml");
    const config = object(
      parse(await readFile(configPath, "utf8")) as unknown,
      "config",
    );
    const reject = async (overrides: Record<string, unknown>) => {
      await writeFile(configPath, stringify({ ...config, ...overrides }));
      await expect(buildProject({ includeSource: false })).rejects.toThrow(
        /capabilit|Invalid App metadata fields/i,
      );
    };
    for (const capabilities of [
      null,
      "session.embed",
      [true],
      ["session.embed", "session.embed"],
      ["Session.embed"],
      ["unknown"],
      ["embed-session"],
      ["daemon.observe"],
      ["session.close"],
      ["session.note.edit"],
      ["session.open"],
      ["session.spawn"],
    ])
      await reject({ capabilities });
    await reject({ app: { capabilities: ["session.embed"] } });
    for (const name of [
      "ipab-capabilities.v1.json",
      "IPAB-Capabilities.v1.JSON",
      "ipab-capabilities.v1.json/index.html",
    ])
      await reject({ capabilities: ["session.embed"], resources: [name] });
  });

  it(
    "builds deterministic deduplicated complete Schema collections from YAML or legacy JSON",
    { tags: ["release-e2e"], timeout: 60_000 },
    async () => {
      await initApp("hello", project);
      await projectTools(project);
      // The unchanged entry only uses console; the schema variants need no Node ambient types.
      await writeFile(
        join(project, "tsconfig.json"),
        JSON.stringify({
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            strict: true,
            lib: ["ES2022", "DOM"],
            types: [],
          },
          files: ["src/main.ts"],
        }),
      );
      const emptyBuild = await buildApp(project);
      const emptyBundle = await loadCar(emptyBuild.output);
      expect(
        JSON.parse(
          await new Response(await emptyBundle.readFile("app.json")).text(),
        ) as unknown,
      ).not.toHaveProperty("supportedSchemas");
      await expect(
        emptyBundle.readFile("resources/supported-schemas.car"),
      ).rejects.toThrow();
      expect(
        await new Response(
          await emptyBundle.readFile("resources/app.cjs"),
        ).text(),
      ).toContain("Hello from your IPAB App.");
      await mkdir(join(project, "schemas"));
      const definition = {
        schema: { type: "string" },
        contentType: "application/json",
      };
      const second = {
        ...definition,
        schema: { type: "string", minLength: 1 },
      };
      for (const [name, value] of [
        ["note.json", definition],
        ["same.json", definition],
        ["other.json", second],
      ] as const)
        await writeFile(join(project, "schemas", name), JSON.stringify(value));
      const selected = {
        entry: "src/main.ts",
        resources: [],
        build: { includeSource: false },
        supportedSchemas: [
          "schemas/note.json",
          "schemas/same.json",
          "schemas/other.json",
        ],
        app: {},
      };
      const yamlPath = join(project, "ipab.yaml");
      await writeFile(
        yamlPath,
        `# Comments do not enter the Bundle.\n${stringify(selected)}`,
      );
      const first = await buildApp(project, { replace: true });
      const firstBytes = await readFile(first.output);
      const bundle = await loadCar(first.output);
      const metadata = JSON.parse(
        await new Response(await bundle.readFile("app.json")).text(),
      ) as unknown;
      expect(metadata).toMatchObject({
        supportedSchemas: "resources/supported-schemas.car",
      });
      const nestedBytes = new Uint8Array(
        await new Response(
          await bundle.readFile("resources/supported-schemas.car"),
        ).arrayBuffer(),
      );
      const iterator = await CarBlockIterator.fromIterable(
        ReadableStream.from([nestedBytes]),
      );
      const roots = (await iterator.getRoots()).map((cid) => cid.toString());
      const encoded = await Promise.all(
        [definition, second].map((value) => encodeSchema(value)),
      );
      const expected = encoded.map((block) => block.cid.toString()).sort();
      expect(roots).toEqual(expected);
      const records: string[] = [];
      for await (const block of iterator) records.push(block.cid.toString());
      expect(records).toEqual(expected);
      expect(
        [
          ...(await readSupportedSchemas(ReadableStream.from([nestedBytes]))),
        ].sort(),
      ).toEqual(expected);
      await expect(bundle.readFile("schemas/note.json")).rejects.toThrow();
      await writeFile(
        yamlPath,
        stringify({
          ...selected,
          supportedSchemas: [...selected.supportedSchemas].reverse(),
        }),
      );
      expect((await buildApp(project, { replace: true })).cid).toBe(first.cid);
      expect(await readFile(first.output)).toEqual(firstBytes);
      await expect(
        prepareApp(project, { replace: true, supportedTypes: [definition] }),
      ).rejects.toThrow("either supportedTypes");
      await writeFile(
        yamlPath,
        stringify({ ...selected, supportedSchemas: [] }),
      );
      expect(
        (
          await buildApp(project, {
            replace: true,
            supportedTypes: [second, definition],
          })
        ).cid,
      ).toBe(first.cid);
      await unlink(yamlPath);
      await writeFile(join(project, "ipab.json"), JSON.stringify(selected));
      expect((await buildApp(project, { replace: true })).cid).toBe(first.cid);
      expect(await readFile(first.output)).toEqual(firstBytes);
      for (const invalid of [
        "{",
        '{"name":"One","name":"Two","entry":{}}',
        JSON.stringify({ type: "string" }),
        JSON.stringify({
          ...definition,
          defaultValue: 1,
        }),
      ]) {
        await writeFile(join(project, "schemas", "note.json"), invalid);
        await expect(buildApp(project, { replace: true })).rejects.toThrow();
        expect(await readFile(first.output)).toEqual(firstBytes);
      }
      expect(
        (await readdir(project)).filter((name) =>
          name.startsWith(".ipab-app-"),
        ),
      ).toEqual([]);
    },
  );

  it("validates hook contracts and detects recursive builds without guessing a strategy", async () => {
    expect(projectBuild(undefined)).toBeUndefined();
    expect(projectBuild({ includeSource: true })).toBeUndefined();
    for (const build of [
      { includeSource: "true" },
      { unknown: true },
      { strategy: "ipab-prebuild", typecheck: [] },
      { strategy: "ipab-prebuild", typecheck: [{}] },
      {
        strategy: "ipab-prebuild",
        typecheck: [{ config: "../secret", entry: "src/main.ts" }],
      },
      {
        strategy: "ipab-prebuild",
        typecheck: [{ config: "config.js", entry: "src/main.ts" }],
      },
      {
        strategy: "ipab-prebuild",
        typecheck: [{ config: "tsconfig.json", entry: "other.ts" }],
      },
      {
        strategy: "ipab-prebuild",
        typecheck: [{ config: "tsconfig.json", entry: "src/main.js" }],
      },
      {
        strategy: "ipab-prebuild",
        typecheck: [
          { config: "tsconfig.json", entry: "src/main.ts", unknown: true },
        ],
      },
    ])
      expect(() => projectBuild(build)).toThrow();
    await mkdir(project);
    const chain = await buildChain(project);
    vi.stubEnv("IPAB_BUILD_CHAIN", JSON.stringify(chain));
    await expect(buildChain(project)).rejects.toThrow("Recursive");
    vi.stubEnv("IPAB_BUILD_CHAIN", '["parent",1]');
    await expect(buildChain(project)).rejects.toThrow("Invalid");
    vi.stubEnv("IPAB_BUILD_CHAIN", "{");
    await expect(buildChain(project)).rejects.toThrow(
      "Invalid IPAB_BUILD_CHAIN",
    );
  });

  it(
    "builds the real Web App template with Vite, preserving front-end assets in one Node App CAR",
    { tags: ["release-e2e"], timeout: 120_000 },
    async () => {
      const initialized = await initApp("web-demo", project, {
        template: resolve("..", "..", "templates", "web-app"),
        parameters: ["webAppDependency=workspace:*"],
      });
      expect(initialized.templateCid).toMatch(/^bafy/);
      await projectTools(project);
      for (const name of [
        "esbuild",
        "vite",
        "@ipab/web-app-sdk",
        "@ipab/cli",
      ]) {
        if (name.startsWith("@ipab/"))
          await mkdir(join(project, "node_modules", "@ipab"), {
            recursive: true,
          });
        await symlink(
          dirname(require.resolve(`${name}/package.json`)),
          join(project, "node_modules", name),
          process.platform === "win32" ? "junction" : "dir",
        );
      }
      const pkgPath = join(project, "package.json");
      const pkg = object(
        JSON.parse(await readFile(pkgPath, "utf8")) as unknown,
        "package",
      );
      const workspace = object(
        JSON.parse(
          await readFile(resolve("..", "..", "package.json"), "utf8"),
        ) as unknown,
        "workspace",
      );
      expect(pkg.packageManager).toBe(workspace.packageManager);
      const scripts = object(pkg.scripts, "scripts");
      await writeFile(
        pkgPath,
        JSON.stringify({
          ...pkg,
          scripts: {
            ...scripts,
            build: String(scripts.build).replace(
              "node node_modules/@ipab/cli/dist/main.js bundle assemble ",
              `node ${JSON.stringify(resolve("dist", "main.js"))} --state-dir ${JSON.stringify(work.stateDir)} bundle assemble --json `,
            ),
          },
        }),
      );
      const runner = process.env.npm_execpath!;
      expect(runner).toMatch(/pnpm(?:\.cjs|\.mjs|\.js|\.exe)?$/);
      const native = !/\.[cm]?js$/.test(runner);
      const built = await promisify(execFile)(
        native ? runner : process.execPath,
        [...(native ? [] : [runner]), "run", "build"],
        { cwd: project },
      );
      expect(result(built.stdout)).toMatchObject({
        kind: "content-bundle",
        imported: true,
      });
      const bundle = await loadCar(join(project, "dist", "app.car"));
      const html = await new Response(
        await bundle.readFile("resources/web/index.html"),
      ).text();
      expect(html).toContain("<title>web-demo</title>");
      const js = /src="\.\/([^"]+\.js)"/.exec(html)?.[1];
      const css = /href="\.\/([^"]+\.css)"/.exec(html)?.[1];
      expect(js).toBeDefined();
      expect(css).toBeDefined();
      expect(
        await new Response(
          await bundle.readFile(`resources/web/${js!}`),
        ).text(),
      ).toContain("Send a greeting");
      expect(
        await new Response(
          await bundle.readFile(`resources/web/${css!}`),
        ).text(),
      ).toContain("#18334b");
      const backend = await new Response(
        await bundle.readFile("resources/app.cjs"),
      ).text();
      expect(backend).toContain("Your App is listening");
      await expect(bundle.readFile("src/server/main.ts")).rejects.toThrow();
      await expect(
        bundle.readFile("node_modules/vite/package.json"),
      ).rejects.toThrow();
      await expect(
        bundle.readFile("scripts/ipab-prebuild.mjs"),
      ).rejects.toThrow();
      const oldCar = await readFile(join(project, "dist", "app.car"));
      await writeFile(
        pkgPath,
        JSON.stringify({
          ...pkg,
          scripts: {
            "ipab-prebuild": `node ${JSON.stringify(resolve("dist", "main.js"))} --state-dir ${JSON.stringify(work.stateDir)} bundle assemble --no-import`,
          },
        }),
      );
      const recursive = await projectToolBuild(work.stateDir, project, {
        replace: true,
        noImport: true,
      });
      expect(recursive.code).toBe(1);
      expect(recursive.err).toContain("Legacy App build configuration");
      expect(await readFile(join(project, "dist", "app.car"))).toEqual(oldCar);
    },
  );

  it(
    "strictly checks both backend and browser entries before running project compilation",
    { tags: ["release-e2e"], timeout: 60_000 },
    async () => {
      const browserConfig = await dualEntryProject(project, buildSignal);
      await writeFile(
        join(project, "src", "browser.ts"),
        "document.body.textContent = 'browser';\nconst unchecked = (value) => value;\n",
      );
      await expect(buildProject()).rejects.toThrow("implicitly has an 'any'");
      await expect(
        readFile(join(project, "dist", "hook-ran")),
      ).rejects.toThrow();
      await writeFile(
        join(project, "src", "browser.ts"),
        "document.body.textContent = 'browser';\n",
      );
      await writeFile(
        join(project, "tsconfig.browser.json"),
        JSON.stringify({ ...browserConfig, files: ["src/other.ts"] }),
      );
      await expect(buildProject()).rejects.toThrow("not included");
      await expect(
        readFile(join(project, "dist", "hook-ran")),
      ).rejects.toThrow();
    },
  );
});
