import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
} from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { dirname, join } from "node:path";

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
  const hubUiSourceDir = fileURLToPath(
    new URL("../../../bundles/hub-ui/dist", import.meta.url),
  );
  const hubUiTargetDir = fileURLToPath(
    new URL("../dist/hub-ui", import.meta.url),
  );
  for (const fileName of ["hub-ui.js", "hub-ui.css"]) {
    if (!existsSync(join(hubUiSourceDir, fileName))) {
      throw new Error(
        `Built @ipab/hub-ui static asset "${fileName}" is missing at ${hubUiSourceDir}. Run pnpm --filter @ipab/hub-ui build first.`,
      );
    }
  }
  rmSync(hubUiTargetDir, { recursive: true, force: true });
  mkdirSync(hubUiTargetDir, { recursive: true });
  cpSync(hubUiSourceDir, hubUiTargetDir, { recursive: true });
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
  const mcpAppsSdk = JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL("../../../packages/mcp-apps-sdk/package.json", import.meta.url),
      ),
      "utf8",
    ),
  );
  const openSdk = JSON.parse(
    readFileSync(
      fileURLToPath(
        new URL("../../../packages/open-sdk/package.json", import.meta.url),
      ),
      "utf8",
    ),
  );
  const cliPkg = JSON.parse(
    readFileSync(
      fileURLToPath(new URL("../package.json", import.meta.url)),
      "utf8",
    ),
  );
  const templateCheckParameters = {
    node: [],
    "web-app": [`webAppDependency=${framework.version}`],
    "mcp-app": [
      `mcpAppsSdkDependency=${mcpAppsSdk.version}`,
      `cliDependency=${cliPkg.version}`,
    ],
    "open-app": [
      `openSdkDependency=${openSdk.version}`,
      `cliDependency=${cliPkg.version}`,
    ],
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
    await renderTemplate(template.tree, "template-check", {
      parameters: templateCheckParameters[selector],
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
  const { buildApp } = await import("../dist/app-authoring.js");
  const { loadBuiltinApps } = await import("../dist/builtins.js");
  const appStageDir = mkdtempSync(
    join(fileURLToPath(new URL("../dist", import.meta.url)), ".builtin-apps-"),
  );
  const appEntries = [];
  try {
    for (const { name, directory } of builtinApps) {
      const source = fileURLToPath(
        new URL(`../../../${directory}/`, import.meta.url),
      );
      const stagedCar = join(appStageDir, `app.${name}.car`);
      await buildApp(source, { output: stagedCar, replace: true });
      const url = new URL(`../dist/builtins/app.${name}.car`, import.meta.url);
      const target = fileURLToPath(url);
      mkdirSync(dirname(target), { recursive: true });
      cpSync(stagedCar, target, { force: true });
      appEntries.push({ name, url });
    }
  } finally {
    rmSync(appStageDir, { recursive: true, force: true });
  }
  await loadBuiltinApps(appEntries);
  if (process.platform !== "win32") {
    const entry = fileURLToPath(new URL("../dist/main.js", import.meta.url));
    chmodSync(entry, statSync(entry).mode | 0o111);
  }
}
