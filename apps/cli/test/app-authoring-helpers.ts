import { mkdir, readFile, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { CarBlockIterator } from "@ipld/car/iterator";
import type { CID } from "multiformats/cid";
import { openBundle } from "@ipab/bundle";
import { stringify } from "yaml";
import { buildApp, initApp as initFromTemplate } from "../src/app-authoring.js";
import { message, object } from "../src/errors.js";
import { cli } from "./helpers.js";

const require = createRequire(import.meta.url);

export const nodeTemplate = resolve("..", "..", "templates", "node");
export const initApp: typeof initFromTemplate = (
  name,
  directory,
  options = {},
) => initFromTemplate(name, directory, { template: nodeTemplate, ...options });
export const appData = {
  name: "Untitled App",
  version: "0.0.0",
  description: "",
  entry: "resources/app.cjs",
};
export const result = (out: string) =>
  object(JSON.parse(out) as unknown, "result");

export async function projectToolBuild(
  stateDir: string,
  directory: string,
  options: {
    replace?: boolean;
    noImport?: boolean;
    includeSource?: boolean;
  } = {},
) {
  let diagnostic = "";
  try {
    const built = await buildApp(directory, {
      ...options,
      diagnostic: (text) => {
        diagnostic += text;
      },
    });
    if (!options.noImport) {
      const imported = await cli(stateDir, ["bundle", "import", built.output]);
      if (imported.code) return imported;
    }
    return {
      code: 0,
      out: JSON.stringify({ ...built, imported: !options.noImport }),
      err: diagnostic,
    };
  } catch (cause) {
    return { code: 1, out: "", err: `${diagnostic}${message(cause)}` };
  }
}

export async function projectTools(root: string) {
  await mkdir(join(root, "node_modules", "@types"), { recursive: true });
  for (const [name, target] of [
    ["typescript", dirname(require.resolve("typescript/package.json"))],
    ["@types/node", dirname(require.resolve("@types/node/package.json"))],
  ])
    await symlink(
      target!,
      join(root, "node_modules", name!),
      process.platform === "win32" ? "junction" : "dir",
    );
}

export async function initHookProject(root: string, signal: AbortSignal) {
  await initApp("hello", root, { signal });
  await projectTools(root);
  // The hook writes its own output; its checked input needs no Node or DOM globals.
  await writeFile(join(root, "src", "main.ts"), "export {};\n");
  await writeFile(
    join(root, "tsconfig.json"),
    JSON.stringify({
      compilerOptions: { strict: true, lib: ["ES2022"], types: [] },
      files: ["src/main.ts"],
    }),
  );
}

export async function dualEntryProject(root: string, signal: AbortSignal) {
  await initHookProject(root, signal);
  await writeFile(join(root, "src", "other.ts"), "export {};\n");
  await writeFile(
    join(root, "src", "browser.ts"),
    "document.body.textContent = 'browser';\n",
  );
  const browserConfig = {
    compilerOptions: {
      target: "ES2022",
      lib: ["ES2022", "DOM"],
      types: [],
      strict: false,
      noCheck: true,
    },
    files: ["src/browser.ts"],
  };
  await writeFile(
    join(root, "tsconfig.browser.json"),
    JSON.stringify(browserConfig),
  );
  await writeFile(
    join(root, "ipab.yaml"),
    stringify({
      entry: "server/app.cjs",
      resources: ["web"],
      build: {
        strategy: "ipab-prebuild",
        typecheck: [
          { config: "tsconfig.json", entry: "src/main.ts" },
          { config: "tsconfig.browser.json", entry: "src/browser.ts" },
        ],
      },
    }),
  );
  const pkgPath = join(root, "package.json");
  const pkg = object(
    JSON.parse(await readFile(pkgPath, "utf8")) as unknown,
    "package",
  );
  await writeFile(
    pkgPath,
    JSON.stringify({
      ...pkg,
      scripts: {
        build: "node forbidden-build.cjs",
        "ipab-prebuild": "node compile.cjs",
      },
    }),
  );
  await writeFile(
    join(root, "compile.cjs"),
    `
const { mkdirSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");
const out = process.env.IPAB_BUILD_DIR;
writeFileSync("dist/hook-ran", "yes");
mkdirSync(join(out, "server"));
mkdirSync(join(out, "web"));
writeFileSync(join(out, "server/app.cjs"), '#!/usr/bin/env node\\nconsole.log("backend");');
writeFileSync(join(out, "web/index.html"), "browser output");
`,
  );
  return browserConfig;
}

export async function loadCar(path: string) {
  const iterator = await CarBlockIterator.fromIterable(
    ReadableStream.from([await readFile(path)]),
  );
  const [root] = await iterator.getRoots();
  const blocks = new Map<string, Uint8Array>();
  for await (const block of iterator)
    blocks.set(block.cid.toString(), block.bytes);
  return openBundle(root!, {
    resolveCid: (cid: CID) => Promise.resolve(blocks.get(cid.toString())!),
  });
}
