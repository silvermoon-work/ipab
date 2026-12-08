import { chmodSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { build as viteBuild } from "vite";

const compilation = spawnSync(
  process.execPath,
  [
    fileURLToPath(import.meta.resolve("typescript/bin/tsc")),
    "--project",
    "tsconfig.build.json",
  ],
  { stdio: "inherit", shell: false },
);
if (compilation.error) throw compilation.error;
process.exitCode = compilation.status ?? 1;
if (process.exitCode === 0) {
  await viteBuild({
    configFile: false,
    root: fileURLToPath(new URL("../src/hub-ui-app/", import.meta.url)),
    base: "/assets/",
    logLevel: "warn",
    plugins: [tailwindcss()],
    resolve: {
      dedupe: ["react", "react-dom"],
    },
    build: {
      outDir: fileURLToPath(new URL("../dist/hub-ui", import.meta.url)),
      emptyOutDir: true,
      target: "es2022",
      cssCodeSplit: false,
      sourcemap: false,
      assetsInlineLimit: 0,
      rolldownOptions: {
        input: fileURLToPath(
          new URL("../src/hub-ui-app/main.tsx", import.meta.url),
        ),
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
  const { buildBundle } = await import("../dist/authoring.js");
  const { seedTemplateSource, seedTemplateNames } =
    await import("../dist/template-source.js");
  const { renderTemplate } = await import("../dist/app-templates.js");
  const framework = JSON.parse(
    readFileSync(
      fileURLToPath(import.meta.resolve("@ipab/web-app-sdk/package.json")),
      "utf8",
    ),
  );
  for (const selector of seedTemplateNames) {
    const built = await buildBundle(
      fileURLToPath(
        new URL(`../../../templates/${selector}/`, import.meta.url),
      ),
      {
        output: fileURLToPath(
          new URL(`../dist/builtins/template.${selector}.car`, import.meta.url),
        ),
        replace: true,
      },
    );
    const template = await seedTemplateSource(selector);
    if (template.cid !== built.cid)
      throw new Error(`Built-in ${selector} template CID does not match.`);
    await renderTemplate(template.tree, "template-check", {
      parameters:
        selector === "web-app"
          ? [`webAppDependency=${framework.version}`]
          : selector === "bundle-viewer"
            ? ["bundleViewerDependency=workspace:*"]
            : [],
    });
  }
  const skill = await buildBundle(
    fileURLToPath(new URL("../../../skills/ipab/", import.meta.url)),
    {
      output: fileURLToPath(
        new URL("../dist/builtins/skill.ipab.car", import.meta.url),
      ),
      replace: true,
    },
  );
  const { seedSkillSource } = await import("../dist/skill-source.js");
  if ((await seedSkillSource()).cid !== skill.cid)
    throw new Error("IPAB Skill seed CID does not match.");
  const { builtinApps } = await import("../dist/builtin-apps.js");
  const { prepareApp } = await import("../dist/app-authoring.js");
  const { loadBuiltinApps } = await import("../dist/builtins.js");
  const appEntries = [];
  for (const { name, directory } of builtinApps) {
    const source = fileURLToPath(
      new URL(`../../../${directory}/`, import.meta.url),
    );
    await prepareApp(source, { replace: true });
    const url = new URL(`../dist/builtins/app.${name}.car`, import.meta.url);
    await buildBundle(join(source, "dist", "prepared-app"), {
      output: fileURLToPath(url),
      replace: true,
    });
    appEntries.push({ name, url });
  }
  await loadBuiltinApps(appEntries);
  if (process.platform !== "win32") {
    const entry = fileURLToPath(new URL("../dist/main.js", import.meta.url));
    chmodSync(entry, statSync(entry).mode | 0o111);
  }
}
