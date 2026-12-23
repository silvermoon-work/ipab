import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const GATEWAY_DIST_DIR = join(REPO_ROOT, "packages", "gateway", "dist");
const GATEWAY_SRC_DIR = join(REPO_ROOT, "packages", "gateway", "src");

const RELATIVE_SPECIFIER_RE =
  /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.[^"']+)["']/g;

function collectReachableJsFiles(entries) {
  const visited = new Set();
  const queue = entries.map((e) => resolve(GATEWAY_DIST_DIR, e));

  while (queue.length > 0) {
    const file = queue.pop();
    if (!file || visited.has(file)) continue;
    if (!existsSync(file)) {
      throw new Error(`Missing @ipab/gateway dist entry: ${file}`);
    }
    visited.add(file);
    const content = readFileSync(file, "utf8");
    for (const match of content.matchAll(RELATIVE_SPECIFIER_RE)) {
      const spec = match[1];
      if (!spec) continue;
      const resolved = resolve(dirname(file), spec);
      if (resolved.startsWith(GATEWAY_DIST_DIR) && !visited.has(resolved)) {
        queue.push(resolved);
      }
    }
    // Also follow type-only relative imports in matching .d.ts so declaration closure stays valid.
    const dtsFile = file.replace(/\.js$/, ".d.ts");
    if (existsSync(dtsFile)) {
      const dtsContent = readFileSync(dtsFile, "utf8");
      for (const match of dtsContent.matchAll(RELATIVE_SPECIFIER_RE)) {
        const spec = match[1];
        if (!spec) continue;
        const resolved = resolve(dirname(file), spec);
        if (resolved.startsWith(GATEWAY_DIST_DIR) && !visited.has(resolved)) {
          queue.push(resolved);
        }
      }
    }
  }
  return visited;
}

/**
 * Copy built `@ipab/gateway` dist artifacts into `<targetDistDir>/internal/gateway/`.
 * When `options.entries` is provided, only the static relative dependency closure
 * of those entries (`.js`, `.js.map`, `.d.ts`, `.d.ts.map`) is copied.
 */
export function embedGatewayDist(targetDistDir, options) {
  if (!existsSync(GATEWAY_DIST_DIR)) {
    throw new Error(
      `Expected built @ipab/gateway output at ${GATEWAY_DIST_DIR}. Build @ipab/gateway first.`,
    );
  }
  const dest = join(targetDistDir, "internal", "gateway");
  const srcDest = join(targetDistDir, "internal", "src");
  rmSync(dest, { recursive: true, force: true });
  rmSync(srcDest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  mkdirSync(srcDest, { recursive: true });

  const entries = options?.entries;
  if (!entries || entries.length === 0) {
    cpSync(GATEWAY_DIST_DIR, dest, { recursive: true });
    if (existsSync(GATEWAY_SRC_DIR)) {
      cpSync(GATEWAY_SRC_DIR, srcDest, { recursive: true });
    }
    return;
  }

  const jsFiles = collectReachableJsFiles(entries);
  for (const jsFile of jsFiles) {
    const base = jsFile.replace(/\.js$/, "");
    for (const suffix of [".js", ".js.map", ".d.ts", ".d.ts.map"]) {
      const src = `${base}${suffix}`;
      if (!existsSync(src)) continue;
      const rel = relative(GATEWAY_DIST_DIR, src);
      const out = join(dest, rel);
      mkdirSync(dirname(out), { recursive: true });
      cpSync(src, out);
    }
    // Copy corresponding TypeScript source so distributed .js.map and .d.ts.map
    // relative `"../src/<file>.ts"` references resolve to real files in the package.
    const relTs = `${relative(GATEWAY_DIST_DIR, base)}.ts`;
    const tsSrc = join(GATEWAY_SRC_DIR, relTs);
    if (existsSync(tsSrc)) {
      const tsOut = join(srcDest, relTs);
      mkdirSync(dirname(tsOut), { recursive: true });
      cpSync(tsSrc, tsOut);
    }
  }
}
