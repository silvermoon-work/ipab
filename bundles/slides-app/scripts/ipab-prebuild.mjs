import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { build as buildNode } from "esbuild";
import { build as buildWeb } from "vite";

const output = process.env.IPAB_BUILD_DIR;
if (!output) throw new Error("Run prepareApp to provide IPAB_BUILD_DIR.");

const require = createRequire(import.meta.url);

await buildNode({
  entryPoints: ["src/main.ts"],
  outfile: join(output, "app.cjs"),
  platform: "node",
  format: "cjs",
  target: "node22.20",
  bundle: true,
  alias: {
    react: dirname(require.resolve("react/package.json")),
    "react-dom": dirname(require.resolve("react-dom/package.json")),
  },
});

await buildWeb({
  configFile: "vite.config.mjs",
  build: {
    outDir: join(output, "web"),
    emptyOutDir: false,
  },
});
