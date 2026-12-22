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
  { stdio: "inherit", shell: false, windowsHide: true },
);
if (compilation.error) throw compilation.error;
process.exitCode = compilation.status ?? 1;
if (process.exitCode === 0) {
  const { buildBundle } = await import("../dist/authoring.js");
  const { seedTemplateSource, seedTemplateNames } =
    await import("../dist/template-source.js");
  const { renderTemplate } = await import("../dist/app-templates.js");
  const { templateDefinition } = await import("../dist/template-definition.js");
  const { readBytes } = await import("@ipab/bundle-builder");
  const templateSdkVersions = JSON.parse(
    readFileSync(
      fileURLToPath(new URL("../template-sdk-versions.json", import.meta.url)),
      "utf8",
    ),
  );
  const cliPkg = JSON.parse(
    readFileSync(
      fileURLToPath(new URL("../package.json", import.meta.url)),
      "utf8",
    ),
  );
  const expectedTemplateDefaults = {
    node: { cliDependency: cliPkg.version },
    "web-app": {
      webAppDependency: templateSdkVersions["@ipab/web-app-sdk"],
      cliDependency: cliPkg.version,
    },
    "mcp-app": {
      mcpAppsSdkDependency: templateSdkVersions["@ipab/mcp-apps-sdk"],
      cliDependency: cliPkg.version,
    },
    "open-app": {
      openSdkDependency: templateSdkVersions["@ipab/open-sdk"],
      cliDependency: cliPkg.version,
    },
  };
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
    const definition = templateDefinition(
      await readBytes(template.tree, template.manifest.entry, 64 * 1024, {}),
    );
    for (const [param, expectedDefault] of Object.entries(
      expectedTemplateDefaults[selector],
    )) {
      const decl = definition.parameters[param];
      if (!decl || decl.default !== expectedDefault) {
        throw new Error(
          `Template ${selector} parameter "${param}" default (${String(decl?.default)}) does not match expected version (${String(expectedDefault)}).`,
        );
      }
    }
    await renderTemplate(template.tree, "template-check", {});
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
  if (process.platform !== "win32") {
    const entry = fileURLToPath(new URL("../dist/main.js", import.meta.url));
    chmodSync(entry, statSync(entry).mode | 0o111);
  }
}
