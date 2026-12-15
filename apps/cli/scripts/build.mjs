import { chmodSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { syncLockedBuiltins } from "./lib/builtins-lock.mjs";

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
  const repoRoot = fileURLToPath(new URL("../../..", import.meta.url));
  const builtinsDir = fileURLToPath(
    new URL("../dist/builtins", import.meta.url),
  );
  const lockPath = fileURLToPath(
    new URL("../builtins.lock.json", import.meta.url),
  );
  const { results } = await syncLockedBuiltins({
    lockPath,
    destDir: builtinsDir,
    repoRoot,
  });

  const skillResult = results.get("skill-ipab");
  if (!skillResult) {
    throw new Error(
      'Builtins lockfile is missing required "skill-ipab" artifact.',
    );
  }
  const { seedSkillSource } = await import("../dist/skill-source.js");
  const seededSkill = await seedSkillSource();
  if (
    !skillResult.localOverride &&
    seededSkill.cid !== skillResult.artifact.cid
  ) {
    throw new Error(
      `IPAB Skill seed CID mismatch: expected ${skillResult.artifact.cid}, got ${seededSkill.cid}.`,
    );
  }

  const { builtinApps } = await import("../dist/builtin-apps.js");
  const { loadBuiltinApps } = await import("../dist/builtins.js");
  const appEntries = builtinApps.map(({ name, reserved }) => {
    const locked = results.get(name);
    if (!locked || locked.artifact.kind !== "app") {
      throw new Error(
        `Builtins lockfile is missing required app artifact "${name}".`,
      );
    }
    return {
      name,
      ...(reserved ? { reserved } : {}),
      url: new URL(
        `../dist/builtins/${locked.artifact.target}`,
        import.meta.url,
      ),
    };
  });
  const loadedApps = await loadBuiltinApps(appEntries);
  for (const { name } of builtinApps) {
    const locked = results.get(name);
    const actualCid = loadedApps.appCids.get(name);
    if (!locked.localOverride && actualCid !== locked.artifact.cid) {
      throw new Error(
        `Built-in app "${name}" CID mismatch: expected ${locked.artifact.cid}, got ${actualCid}.`,
      );
    }
  }
  if (process.platform !== "win32") {
    const entry = fileURLToPath(new URL("../dist/main.js", import.meta.url));
    chmodSync(entry, statSync(entry).mode | 0o111);
  }
}
