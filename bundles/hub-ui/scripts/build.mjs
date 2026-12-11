import { existsSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import tailwindcss from "@tailwindcss/vite";
import { build as viteBuild } from "vite";

const outDir = fileURLToPath(new URL("../dist", import.meta.url));

await viteBuild({
  configFile: false,
  root: fileURLToPath(new URL("../src/", import.meta.url)),
  base: "/assets/",
  logLevel: "warn",
  plugins: [tailwindcss()],
  resolve: {
    dedupe: ["react", "react-dom"],
  },
  build: {
    outDir,
    emptyOutDir: true,
    target: "es2022",
    cssCodeSplit: false,
    sourcemap: false,
    assetsInlineLimit: 0,
    rolldownOptions: {
      input: fileURLToPath(new URL("../src/main.tsx", import.meta.url)),
      onwarn(warning, defaultHandler) {
        if (
          warning.code === "MODULE_LEVEL_DIRECTIVE" &&
          warning.message.includes('"use client"')
        ) {
          return;
        }
        defaultHandler(warning);
      },
      output: {
        format: "es",
        codeSplitting: false,
        entryFileNames: "hub-ui.js",
        assetFileNames: (assetInfo) =>
          assetInfo.names.some((name) => name.endsWith(".css"))
            ? "hub-ui.css"
            : "[name][extname]",
      },
    },
  },
});

for (const fileName of ["hub-ui.js", "hub-ui.css"]) {
  if (!existsSync(join(outDir, fileName))) {
    throw new Error(
      `Expected @ipab/hub-ui build artifact "${fileName}" is missing.`,
    );
  }
}
