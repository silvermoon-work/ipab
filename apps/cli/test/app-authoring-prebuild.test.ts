import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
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
import { stringify } from "yaml";
import { readSupportedSchemas } from "../src/supported-schemas.js";
import { buildApp, prepareApp } from "../src/app-authoring.js";
import { object } from "../src/errors.js";
import { fixture } from "./helpers.js";
import { buildChain, projectBuild } from "../src/app-prebuild.js";
import {
  dualEntryProject,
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
              "node node_modules/@ipab/cli/dist/main.js build ",
              `node ${JSON.stringify(resolve("dist", "main.js"))} --state-dir ${JSON.stringify(work.stateDir)} --json build `,
            ),
          },
        }),
      );
      const runner = process.env.npm_execpath!;
      expect(runner).toMatch(/pnpm(?:\.cjs|\.mjs|\.js|\.exe)?$/);
      const built = await promisify(execFile)(
        runner.endsWith(".exe") ? runner : process.execPath,
        [...(runner.endsWith(".exe") ? [] : [runner]), "run", "build"],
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
            "ipab-prebuild": `node ${JSON.stringify(resolve("dist", "main.js"))} --state-dir ${JSON.stringify(work.stateDir)} build --no-import`,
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
    "builds the React viewer template with shared SSR code, hydration assets and an exact supported type",
    { timeout: 120_000 },
    async () => {
      await initApp("reader", project, {
        template: resolve("../../templates/bundle-viewer"),
        parameters: [
          `bundleViewerDependency=link:${dirname(require.resolve("@ipab/bundle-viewer-sdk/package.json")).replaceAll("\\", "/")}`,
        ],
      });
      await projectTools(project);
      for (const name of [
        "esbuild",
        "vite",
        "@ipab/bundle-viewer-sdk",
        "react",
        "react-dom",
        "@types/react",
        "@types/react-dom",
      ]) {
        await mkdir(dirname(join(project, "node_modules", name)), {
          recursive: true,
        });
        await symlink(
          dirname(require.resolve(`${name}/package.json`)),
          join(project, "node_modules", name),
          process.platform === "win32" ? "junction" : "dir",
        );
      }
      const built = await buildApp(project, { includeSource: false });
      const bundle = await loadCar(built.output);
      const html = await new Response(
        await bundle.readFile("resources/web/index.html"),
      ).text();
      expect(html).toContain("<!--ipab:viewer-->");
      expect(html).toContain("<!--ipab:state-->");
      const js = /src="\.\/([^"]+\.js)"/.exec(html)?.[1];
      expect(js).toBeDefined();
      expect(
        await new Response(
          await bundle.readFile(`resources/web/${js!}`),
        ).text(),
      ).toContain("Missing SSR viewer or state");
      const backend = await new Response(
        await bundle.readFile("resources/app.cjs"),
      ).text();
      expect(backend).toContain(
        "Content Bundle type does not match this viewer",
      );
      const schemas = await readSupportedSchemas(
        await bundle.readFile("resources/supported-schemas.car"),
      );
      expect(schemas.size).toBe(1);
      const declared = JSON.parse(
        await readFile(join(project, "schemas/content.json"), "utf8"),
      ) as unknown;
      expect(schemas).toContain((await encodeSchema(declared)).cid.toString());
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
