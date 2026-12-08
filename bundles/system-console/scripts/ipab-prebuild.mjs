import { build as buildNode } from "esbuild";
import { build as buildWeb } from "vite";
import { dirname, join } from "node:path";
import { createRequire } from "node:module";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";

const output = process.env.IPAB_BUILD_DIR;
if (!output) throw new Error("Run prepareApp to provide IPAB_BUILD_DIR.");
const require = createRequire(import.meta.url);

writeFileSync(
  join(output, "console-config.json"),
  `${JSON.stringify(
    {
      schemaVersion: 1,
      title: "IPAB System Console",
      defaultTab: "overview",
    },
    null,
    2,
  )}\n`,
);

await buildNode({
  entryPoints: ["src/server/main.ts"],
  outfile: join(output, "app.cjs"),
  platform: "node",
  format: "cjs",
  target: "node22",
  bundle: true,
  alias: {
    react: dirname(require.resolve("react/package.json")),
    "react-dom": dirname(require.resolve("react-dom/package.json")),
  },
});

await buildWeb({
  configFile: "vite.config.mjs",
  build: { outDir: join(output, "web"), emptyOutDir: false },
});

const mcp = await buildNode({
  entryPoints: ["src/web/mcp-view.tsx"],
  platform: "browser",
  format: "iife",
  target: "es2022",
  bundle: true,
  minify: true,
  write: false,
  alias: {
    react: dirname(require.resolve("react/package.json")),
    "react-dom": dirname(require.resolve("react-dom/package.json")),
  },
});

const script = mcp.outputFiles[0].text.replace(/<\/script/gi, "<\\/script");
const css = readFileSync("src/web/style.css", "utf8").replace(
  /<\/style/gi,
  "<\\/style",
);
mkdirSync(join(output, "mcp"), { recursive: true });
writeFileSync(
  join(output, "mcp", "console.html"),
  `<!doctype html>
<html lang="en"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>IPAB System Console</title><style>${css}</style></head>
<body><div id="console"></div><script>${script}</script></body></html>
`,
);
