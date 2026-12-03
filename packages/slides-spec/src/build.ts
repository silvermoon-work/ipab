import {
  copyFile,
  mkdir,
  readdir,
  readFile,
  stat,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { build as esbuild } from "esbuild";
import { encodeBundleCar, fileTree, memoryFile } from "@ipab/bundle-builder";
import type { FileReader, ReadonlyFileTree } from "@ipab/bundle-builder";
import { stringify as stringifyYaml } from "yaml";
import { normalizeAssetPath } from "./paths.js";
import {
  createDefaultHostModules,
  loadSlideTemplateFromSource,
  renderSlideToHtml,
} from "./runtime.js";
import {
  flattenDeckSlides,
  parseSlideDeck,
  parseSlideTemplate,
  slideDeckType,
  slideTemplateType,
  stringifySlideDeck,
  stringifySlideTemplate,
  validateSlideData,
} from "./schemas.js";
import type { SlideDeckDocument, SlideTemplateManifest } from "./schemas.js";

const TEMPLATE_ALIAS_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;

export interface BuildSlideTemplateModuleOptions {
  readonly entryFile: string;
  readonly outfile: string;
  readonly externalModules?: readonly string[];
}

export interface BuildSlideTemplateModuleResult {
  readonly outfile: string;
  readonly bytes: number;
}

export interface BuildSlideTemplateBundleOptions {
  readonly sourceDir: string;
  readonly outDir: string;
  readonly outCar?: string;
}

export interface BuildSlideTemplateBundleResult {
  readonly manifest: SlideTemplateManifest;
  readonly dir: string;
  readonly carPath?: string;
  readonly cid?: string;
}

export interface AssembleSelfContainedDeckOptions {
  readonly deckYamlPath?: string;
  readonly deck?: SlideDeckDocument;
  readonly title?: string;
  readonly description?: string;
  readonly assetsDir?: string;
  readonly templates: Readonly<Record<string, string>>;
  readonly outDir: string;
  readonly outCar?: string;
}

export interface AssembleSelfContainedDeckResult {
  readonly deck: SlideDeckDocument;
  readonly dir: string;
  readonly carPath?: string;
  readonly cid?: string;
}

function wrapCommonJsAsSlideFactory(cjsCode: string): string {
  return `/* eslint-disable */
export default function createSlideTemplate(host) {
  const __modules = {
    react: host.React,
    "react/jsx-runtime": host.jsxRuntime,
    "react/jsx-dev-runtime": host.jsxDevRuntime ?? host.jsxRuntime,
    ...(host.modules ?? {}),
  };
  const require = (id) => {
    if (Object.prototype.hasOwnProperty.call(__modules, id)) return __modules[id];
    throw new Error(\`Slide template requested unavailable host module: \${id}\`);
  };
  const module = { exports: {} };
  const exports = module.exports;
  (function (require, module, exports) {
${cjsCode}
  })(require, module, exports);
  const resolved = module.exports && module.exports.__esModule ? module.exports.default : module.exports;
  if (typeof resolved !== "function") {
    throw new Error("Slide template entry must default-export a React component function");
  }
  return resolved;
}
`;
}

export async function buildSlideTemplateModule(
  options: BuildSlideTemplateModuleOptions,
): Promise<BuildSlideTemplateModuleResult> {
  const external = [
    "react",
    "react/jsx-runtime",
    "react/jsx-dev-runtime",
    ...(options.externalModules ?? []),
  ];
  const result = await esbuild({
    entryPoints: [options.entryFile],
    bundle: true,
    write: false,
    format: "cjs",
    platform: "neutral",
    mainFields: ["module", "main"],
    jsx: "automatic",
    external,
    target: "es2022",
  });

  const output = result.outputFiles[0];
  if (!output) {
    throw new Error(`esbuild produced no output for ${options.entryFile}`);
  }

  const wrapped = wrapCommonJsAsSlideFactory(output.text);
  await mkdir(path.dirname(options.outfile), { recursive: true });
  const bytes = Buffer.from(wrapped, "utf8");
  await writeFile(options.outfile, bytes);
  return {
    outfile: options.outfile,
    bytes: bytes.byteLength,
  };
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await stat(target);
    return true;
  } catch {
    return false;
  }
}

async function copyDirectoryRecursive(
  srcDir: string,
  destDir: string,
): Promise<void> {
  await mkdir(destDir, { recursive: true });
  const entries = await readdir(srcDir, { withFileTypes: true });
  for (const entry of entries) {
    const srcPath = path.join(srcDir, entry.name);
    const destPath = path.join(destDir, entry.name);
    if (entry.isDirectory()) {
      await copyDirectoryRecursive(srcPath, destPath);
    } else if (entry.isFile()) {
      await copyFile(srcPath, destPath);
    }
  }
}

async function createDirectoryFileTree(dir: string): Promise<ReadonlyFileTree> {
  const files = new Map<string, FileReader>();
  const walk = async (currentDir: string, relPrefix: string): Promise<void> => {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        await walk(fullPath, relPath);
      } else if (entry.isFile()) {
        files.set(relPath, async (readOptions) => {
          readOptions.signal?.throwIfAborted();
          const data = await readFile(fullPath);
          return memoryFile(data, readOptions);
        });
      }
    }
  };
  await walk(dir, "");
  return fileTree(files);
}

async function writeBundleCar(dir: string, outCar: string): Promise<string> {
  const tree = await createDirectoryFileTree(dir);
  const encoded = await encodeBundleCar(tree);
  try {
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    const reader = encoded.stream.getReader();
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
      totalBytes += next.value.byteLength;
    }
    const carBytes = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      carBytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    await mkdir(path.dirname(outCar), { recursive: true });
    await writeFile(outCar, carBytes);
    return encoded.cid.toString();
  } finally {
    await encoded.close();
  }
}

async function resolveTemplateEntrySource(
  sourceDir: string,
  configuredEntry: string,
): Promise<{ filePath: string; shouldBundle: boolean }> {
  const srcCandidates = [
    path.join(sourceDir, "src", "index.tsx"),
    path.join(sourceDir, "src", "index.ts"),
    path.join(sourceDir, "src", "index.jsx"),
    path.join(sourceDir, "src", "index.js"),
  ];
  for (const candidate of srcCandidates) {
    if (await pathExists(candidate)) {
      return { filePath: candidate, shouldBundle: true };
    }
  }
  const directPath = path.join(sourceDir, configuredEntry);
  if (await pathExists(directPath)) {
    const ext = path.extname(directPath).toLowerCase();
    return {
      filePath: directPath,
      shouldBundle: ext === ".tsx" || ext === ".ts" || ext === ".jsx",
    };
  }
  throw new Error(
    `Cannot find slide template entry source in "${sourceDir}" (checked src/index.{tsx,ts,jsx,js} and "${configuredEntry}")`,
  );
}

export async function buildSlideTemplateBundle(
  options: BuildSlideTemplateBundleOptions,
): Promise<BuildSlideTemplateBundleResult> {
  const templateYamlPath = path.join(options.sourceDir, "template.yaml");
  const rawYaml = await readFile(templateYamlPath, "utf8");
  const manifest = parseSlideTemplate(rawYaml);

  await mkdir(options.outDir, { recursive: true });

  const entrySource = await resolveTemplateEntrySource(
    options.sourceDir,
    manifest.implementation.entry,
  );
  const outEntryPath = path.join(options.outDir, manifest.implementation.entry);
  if (entrySource.shouldBundle) {
    await buildSlideTemplateModule({
      entryFile: entrySource.filePath,
      outfile: outEntryPath,
      ...(manifest.runtime.modules !== undefined
        ? { externalModules: manifest.runtime.modules }
        : {}),
    });
  } else {
    await mkdir(path.dirname(outEntryPath), { recursive: true });
    await copyFile(entrySource.filePath, outEntryPath);
  }

  for (const styleRel of manifest.implementation.styles ?? []) {
    const directStyle = path.join(options.sourceDir, styleRel);
    const srcStyle = styleRel.startsWith("impl/")
      ? path.join(options.sourceDir, "src", styleRel.slice("impl/".length))
      : undefined;

    let styleSource: string | undefined;
    if (await pathExists(directStyle)) {
      styleSource = directStyle;
    } else if (srcStyle !== undefined && (await pathExists(srcStyle))) {
      styleSource = srcStyle;
    }
    if (styleSource === undefined) {
      throw new Error(
        `Missing style file "${styleRel}" declared by template "${manifest.id}"`,
      );
    }
    const outStylePath = path.join(options.outDir, styleRel);
    await mkdir(path.dirname(outStylePath), { recursive: true });
    await copyFile(styleSource, outStylePath);
  }

  const assetsSourceDir = path.join(options.sourceDir, "assets");
  if (await pathExists(assetsSourceDir)) {
    const assetsStat = await stat(assetsSourceDir);
    if (assetsStat.isDirectory()) {
      await copyDirectoryRecursive(
        assetsSourceDir,
        path.join(options.outDir, "assets"),
      );
    }
  }

  await writeFile(
    path.join(options.outDir, ".bundle.yaml"),
    stringifyYaml({
      title: manifest.title,
      description: manifest.description,
      entry: "template.yaml",
      type: ".bundle-type.yaml",
    }),
    "utf8",
  );
  await writeFile(
    path.join(options.outDir, ".bundle-type.yaml"),
    stringifyYaml(slideTemplateType),
    "utf8",
  );
  await writeFile(
    path.join(options.outDir, "template.yaml"),
    stringifySlideTemplate(manifest),
    "utf8",
  );

  // Verify the built template actually loads and renders its example payload.
  const builtSource = await readFile(outEntryPath, "utf8");
  const host = createDefaultHostModules();
  const component = await loadSlideTemplateFromSource(builtSource, host);
  renderSlideToHtml(
    component,
    {
      data: manifest.example,
      resolveAsset: normalizeAssetPath,
      meta: {
        slideId: "example",
        slideIndex: 0,
        slideCount: 1,
        deckTitle: manifest.title,
        templateId: manifest.id,
      },
    },
    host,
  );

  if (options.outCar !== undefined) {
    const cid = await writeBundleCar(options.outDir, options.outCar);
    return {
      manifest,
      dir: options.outDir,
      carPath: options.outCar,
      cid,
    };
  }

  return {
    manifest,
    dir: options.outDir,
  };
}

export async function assembleSelfContainedDeck(
  options: AssembleSelfContainedDeckOptions,
): Promise<AssembleSelfContainedDeckResult> {
  let rawDeck: unknown;
  if (options.deck !== undefined) {
    rawDeck = options.deck;
  } else if (options.deckYamlPath !== undefined) {
    rawDeck = await readFile(options.deckYamlPath, "utf8");
  } else {
    throw new Error(
      "assembleSelfContainedDeck requires either deck or deckYamlPath",
    );
  }

  const deck = parseSlideDeck(rawDeck);
  await mkdir(options.outDir, { recursive: true });

  const mountedManifests = new Map<string, SlideTemplateManifest>();
  for (const [alias, templateDir] of Object.entries(options.templates)) {
    if (!TEMPLATE_ALIAS_RE.test(alias)) {
      throw new Error(`Invalid template alias "${alias}"`);
    }
    const mountedDir = path.join(options.outDir, "templates", alias);
    await copyDirectoryRecursive(templateDir, mountedDir);

    const mountedYamlPath = path.join(mountedDir, "template.yaml");
    const manifest = parseSlideTemplate(
      await readFile(mountedYamlPath, "utf8"),
    );
    const entryPath = path.join(mountedDir, manifest.implementation.entry);
    if (!(await pathExists(entryPath))) {
      throw new Error(
        `Mounted template "${alias}" is missing entry "${manifest.implementation.entry}"`,
      );
    }
    for (const stylePath of manifest.implementation.styles ?? []) {
      if (!(await pathExists(path.join(mountedDir, stylePath)))) {
        throw new Error(
          `Mounted template "${alias}" is missing style "${stylePath}"`,
        );
      }
    }
    mountedManifests.set(alias, manifest);
  }

  for (const { slide } of flattenDeckSlides(deck)) {
    const templateManifest = mountedManifests.get(slide.template);
    if (!templateManifest) {
      throw new Error(
        `Slide "${slide.id}" references unmounted template "${slide.template}"`,
      );
    }
    validateSlideData(templateManifest, slide.data);
  }

  if (options.assetsDir !== undefined) {
    await copyDirectoryRecursive(
      options.assetsDir,
      path.join(options.outDir, "assets"),
    );
  }

  await writeFile(
    path.join(options.outDir, ".bundle.yaml"),
    stringifyYaml({
      title: options.title ?? deck.title,
      description: options.description ?? deck.description ?? "",
      entry: "deck.yaml",
      type: ".bundle-type.yaml",
    }),
    "utf8",
  );
  await writeFile(
    path.join(options.outDir, ".bundle-type.yaml"),
    stringifyYaml(slideDeckType),
    "utf8",
  );
  await writeFile(
    path.join(options.outDir, "deck.yaml"),
    stringifySlideDeck(deck),
    "utf8",
  );

  if (options.outCar !== undefined) {
    const cid = await writeBundleCar(options.outDir, options.outCar);
    return {
      deck,
      dir: options.outDir,
      carPath: options.outCar,
      cid,
    };
  }

  return {
    deck,
    dir: options.outDir,
  };
}
