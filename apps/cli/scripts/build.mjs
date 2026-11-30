import { chmodSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";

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
  const { buildBundle } = await import("../dist/authoring.js");
  const { seedTemplateSource, seedTemplateNames } =
    await import("../dist/template-source.js");
  const { renderTemplate } = await import("../dist/app-templates.js");
  const framework = JSON.parse(
    readFileSync(
      fileURLToPath(import.meta.resolve("@ipab/web-app/package.json")),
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
          : selector === "check"
            ? ["checkSdkDependency=workspace:*"]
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
  const { builtinContent } = await import("../dist/builtins.js");
  const builtins = await builtinContent();
  if (
    builtins.pins.find((pin) => pin.name === "builtin:skill.ipab")?.cid !==
    skill.cid
  )
    throw new Error("Built-in IPAB Skill CID does not match.");
  if (process.platform !== "win32") {
    const entry = fileURLToPath(new URL("../dist/main.js", import.meta.url));
    chmodSync(entry, statSync(entry).mode | 0o111);
  }
}
