import { build } from "esbuild";
import { join } from "node:path";

const output = process.env.IPAB_BUILD_DIR;
if (!output) throw new Error("Use prepareApp to provide IPAB_BUILD_DIR.");
await build({
  entryPoints: ["src/main.ts"],
  outfile: join(output, "app.cjs"),
  platform: "node",
  format: "cjs",
  target: "node22.15",
  bundle: true,
});
await build({
  entryPoints: ["src/browser.ts"],
  outfile: join(output, "web", "note.js"),
  platform: "browser",
  format: "iife",
  target: "es2022",
  bundle: true,
});
