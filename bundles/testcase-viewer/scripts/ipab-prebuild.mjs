import { build as buildEsbuild } from "esbuild";
import { build as buildWeb } from "vite";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";

const output = process.env.IPAB_BUILD_DIR;
if (!output) throw new Error("Preparation must provide IPAB_BUILD_DIR.");
const require = createRequire(import.meta.url);
const reactAlias = {
  react: dirname(require.resolve("react/package.json")),
  "react-dom": dirname(require.resolve("react-dom/package.json")),
};

await buildEsbuild({
  entryPoints: ["src/server/main.ts"],
  outfile: join(output, "app.cjs"),
  platform: "node",
  format: "cjs",
  target: "node22.20",
  bundle: true,
  alias: reactAlias,
});
await buildWeb({
  configFile: "vite.config.mjs",
  build: { outDir: join(output, "web"), emptyOutDir: false },
});

const mcpBundle = await buildEsbuild({
  entryPoints: ["src/web/mcp-view.tsx"],
  platform: "browser",
  format: "iife",
  target: "es2022",
  bundle: true,
  minify: true,
  write: false,
  alias: reactAlias,
});
const scriptCode = mcpBundle.outputFiles[0].text.replace(
  /<\/script/gi,
  "<\\/script",
);
const styleCss = readFileSync("src/web/style.css", "utf8").replace(
  /<\/style/gi,
  "<\\/style",
);
const mcpHtml = [
  "<!doctype html>",
  '<html lang="zh-CN">',
  "  <head>",
  '    <meta charset="UTF-8" />',
  '    <meta name="viewport" content="width=device-width, initial-scale=1.0" />',
  "    <title>IPAB Test Case Viewer</title>",
  `    <style>${styleCss}</style>`,
  "  </head>",
  "  <body>",
  '    <div id="ipab-mcp-viewer"></div>',
  `    <script>${scriptCode}</script>`,
  "  </body>",
  "</html>",
  "",
].join("\n");
mkdirSync(join(output, "mcp"), { recursive: true });
writeFileSync(join(output, "mcp", "viewer.html"), mcpHtml, "utf8");
