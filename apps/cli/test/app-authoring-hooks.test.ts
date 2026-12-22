import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  mkdir,
  readFile,
  readdir,
  realpath,
  symlink,
  unlink,
  writeFile,
} from "node:fs/promises";
import * as processes from "node:child_process";
import { delimiter, dirname, join, resolve } from "node:path";
import { stringify } from "yaml";
import { buildApp } from "../src/app-authoring.js";
import { object } from "../src/errors.js";
import { fixture } from "./helpers.js";
import { runPrebuild } from "../src/app-prebuild.js";
import {
  dualEntryProject,
  initApp,
  initHookProject,
  loadCar,
  projectToolBuild,
  projectTools,
  result,
} from "./app-authoring-helpers.js";

vi.mock("node:child_process", async () => {
  const original =
    await vi.importActual<typeof processes>("node:child_process");
  return { ...original, spawn: vi.fn(original.spawn) };
});

describe("App-first authoring hooks", { tags: ["release-e2e"] }, () => {
  let work: Awaited<ReturnType<typeof fixture>>;
  let project: string;
  let buildSignal: AbortSignal;
  let buildLifetime: AbortController;
  let pendingBuild: ReturnType<typeof buildApp> | undefined;
  async function buildProject(options: Parameters<typeof buildApp>[1] = {}) {
    const pending = buildApp(project, { ...options, signal: buildSignal });
    pendingBuild = pending;
    try {
      return await pending;
    } finally {
      pendingBuild = undefined;
    }
  }
  beforeEach(async ({ signal }) => {
    buildLifetime = new AbortController();
    buildSignal = AbortSignal.any([signal, buildLifetime.signal]);
    pendingBuild = undefined;
    work = await fixture(buildSignal);
    const config = join(work.root, "store.json");
    await writeFile(config, JSON.stringify(work.store.configuration));
    vi.stubEnv("TASK_CONTENT_CONFIG", config);
    project = join(work.root, "hello");
  });
  afterEach(async () => {
    buildLifetime.abort();
    if (pendingBuild) await Promise.allSettled([pendingBuild]);
    vi.mocked(processes.spawn).mockReset();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await work.cleanup();
  });

  it(
    "assembles fresh hook output, skips lifecycle hooks and rejects invalid programs without replacing the CAR",
    { tags: ["release-e2e"], timeout: 120_000 },
    async () => {
      await initHookProject(project, buildSignal);
      const config = {
        entry: "app.cjs",
        resources: ["web"],
        build: {
          strategy: "ipab-prebuild",
          typecheck: [{ config: "tsconfig.json", entry: "src/main.ts" }],
        },
        app: { icon: "resources/web/icon.svg" },
      };
      await writeFile(join(project, "ipab.yaml"), stringify(config));
      const hook = join(project, "prebuild.mjs");
      const writeHook = async (source: string) =>
        writeFile(
          hook,
          `
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
console.error("prebuild diagnostic");
const output = process.env.IPAB_BUILD_DIR;
await mkdir(join(output, "web"));
await writeFile(join(output, "app.cjs"), ${JSON.stringify(source)});
await writeFile(join(output, "web", "index.html"), "<h1>Fresh output</h1>");
await writeFile(join(output, "web", "icon.svg"), "<svg/>");
`,
        );
      await writeHook('console.log("fresh");');
      const pkgPath = join(project, "package.json");
      const pkg = object(
        JSON.parse(await readFile(pkgPath, "utf8")) as unknown,
        "package",
      );
      await writeFile(
        pkgPath,
        JSON.stringify({
          ...pkg,
          scripts: {
            build: "ipab build",
            "ipab-prebuild": "node prebuild.mjs",
            "preipab-prebuild": "node missing-pre-hook.cjs",
            "postipab-prebuild": "node missing-post-hook.cjs",
          },
        }),
      );
      const first = await projectToolBuild(work.stateDir, project, {
        noImport: true,
      });
      expect(first.code, first.err).toBe(0);
      expect(first.err).toContain("prebuild diagnostic");
      expect(result(first.out).imported).toBe(false);
      const carPath = join(project, "dist", "app.car");
      const original = await readFile(carPath);
      const bundle = await loadCar(carPath);
      expect(
        await new Response(
          await bundle.readFile("resources/web/index.html"),
        ).text(),
      ).toContain("Fresh output");
      expect(
        await new Response(await bundle.readFile("resources/app.cjs")).text(),
      ).toBe('console.log("fresh");');
      for (const source of [
        'require("external-package");',
        "export const valid = 1;",
      ]) {
        await writeHook(source);
        await expect(buildApp(project, { replace: true })).rejects.toThrow();
        expect(await readFile(carPath)).toEqual(original);
      }
      await writeFile(hook, "process.exitCode = 7;");
      await expect(buildApp(project, { replace: true })).rejects.toThrow(
        "ipab-prebuild failed",
      );
      expect(await readFile(carPath)).toEqual(original);
      await writeFile(hook, 'console.log("No output");');
      await expect(buildApp(project, { replace: true })).rejects.toThrow();
      expect(await readFile(carPath)).toEqual(original);
      await writeHook('console.log("fresh");');
      await writeFile(
        hook,
        `${await readFile(hook, "utf8")}\nawait writeFile(join(output, "app.cjs"), new Uint8Array([0xff]));`,
      );
      await expect(buildApp(project, { replace: true })).rejects.toThrow(
        "valid Node CommonJS",
      );
      expect(await readFile(carPath)).toEqual(original);
      await writeHook('console.log("fresh");');
      await writeFile(
        hook,
        `${await readFile(hook, "utf8")}\nawait mkdir(join(output, "web", ".private"));`,
      );
      await expect(buildApp(project, { replace: true })).rejects.toThrow(
        "Hidden prebuilt resources",
      );
      expect(await readFile(carPath)).toEqual(original);
      expect(
        (await readdir(project)).filter((name) =>
          name.startsWith(".ipab-app-"),
        ),
      ).toEqual([]);
    },
  );

  it(
    "preserves both CARs when a dual-entry prebuild changes source",
    { tags: ["release-e2e"], timeout: 60_000 },
    async () => {
      await dualEntryProject(project, buildSignal);
      await mkdir(join(project, "dist"));
      await buildProject();
      const bundle = await loadCar(join(project, "dist", "app.car"));
      expect(
        await new Response(await bundle.readFile("resources/app.cjs")).text(),
      ).toBe('#!/usr/bin/env node\nconsole.log("backend");');
      expect(
        await new Response(
          await bundle.readFile("resources/web/index.html"),
        ).text(),
      ).toBe("browser output");
      await expect(
        bundle.readFile("resources/server/app.cjs"),
      ).rejects.toThrow();
      const appBytes = await readFile(join(project, "dist", "app.car"));
      const sourceBytes = await readFile(
        join(project, "dist", "app.source.car"),
      );
      await writeFile(
        join(project, "compile.cjs"),
        `${await readFile(join(project, "compile.cjs"), "utf8")}\nwriteFileSync("src/main.ts", "console.log('changed during hook');");`,
      );
      await expect(buildProject({ replace: true })).rejects.toThrow(
        "source changed",
      );
      expect(await readFile(join(project, "dist", "app.car"))).toEqual(
        appBytes,
      );
      expect(await readFile(join(project, "dist", "app.source.car"))).toEqual(
        sourceBytes,
      );
    },
  );

  it("preserves stream failures and diagnostic failures while stopping the owned hook", async () => {
    await mkdir(project);
    const output = join(project, "output");
    await mkdir(output);
    const pkg = { scripts: { "ipab-prebuild": "node wait.cjs" } };
    await writeFile(join(project, "package.json"), JSON.stringify(pkg));
    await writeFile(
      join(project, "wait.cjs"),
      'console.log("HOOK_WAITING"); setInterval(() => {}, 1000);',
    );
    const failure = new Error("Diagnostic sink failed.");
    await expect(
      runPrebuild(project, output, pkg, [], {
        diagnostic(text) {
          if (text.includes("HOOK_WAITING")) throw failure;
        },
      }),
    ).rejects.toBe(failure);
    const original =
      await vi.importActual<typeof processes>("node:child_process");
    const streamFailure = new Error("Hook stdout failed.");
    let owned: ReturnType<typeof processes.spawn> | undefined;
    vi.mocked(processes.spawn).mockImplementation((...args) => {
      const forwardedOptions = Array.isArray(args[1]) ? args[2] : args[1];
      expect(forwardedOptions).toMatchObject({ windowsHide: true });
      const child = original.spawn(...args);
      owned = child;
      return child;
    });
    await expect(
      runPrebuild(project, output, pkg, [], {
        diagnostic(text) {
          if (text.includes("HOOK_WAITING"))
            owned!.stdout!.emit("error", streamFailure);
        },
      }),
    ).rejects.toBe(streamFailure);
    expect(owned!.exitCode !== null || owned!.signalCode !== null).toBe(true);
  }, 30_000);

  it("reports compiler stream errors instead of accepting truncated validation output", async () => {
    await initApp("hello", project);
    await projectTools(project);
    const original =
      await vi.importActual<typeof processes>("node:child_process");
    const failure = new Error("Compiler stdout failed.");
    vi.mocked(processes.spawn).mockImplementation((...args) => {
      const forwardedOptions = Array.isArray(args[1]) ? args[2] : args[1];
      expect(forwardedOptions).toMatchObject({ windowsHide: true });
      const child = original.spawn(...args);
      child.stdout!.once("data", () => {
        child.stdout!.emit("error", failure);
      });
      return child;
    });
    await expect(buildApp(project)).rejects.toBe(failure);
    expect(
      (await readdir(project)).filter((name) => name.startsWith(".ipab-app-")),
    ).toEqual([]);
  }, 30_000);

  it("waits for an aborted compiler to close before removing its project", async () => {
    await initApp("hello", project);
    await projectTools(project);
    const original =
      await vi.importActual<typeof processes>("node:child_process");
    const failure = new Error("Stop compiler.");
    let owned: ReturnType<typeof processes.spawn> | undefined;
    vi.mocked(processes.spawn).mockImplementation((...args) => {
      const forwardedOptions = Array.isArray(args[1]) ? args[2] : args[1];
      expect(forwardedOptions).toMatchObject({ windowsHide: true });
      const child = original.spawn(...args);
      owned = child;
      child.stdout!.once("data", () => {
        buildLifetime.abort(failure);
      });
      return child;
    });
    await expect(buildProject()).rejects.toMatchObject({
      name: "AbortError",
      cause: failure,
    });
    expect(owned).toBeDefined();
    expect(owned!.exitCode !== null || owned!.signalCode !== null).toBe(true);
    expect(
      (await readdir(project)).filter((name) => name.startsWith(".ipab-app-")),
    ).toEqual([]);
  }, 30_000);

  it("decodes hook diagnostics across UTF-8 stream chunks", async () => {
    await mkdir(project);
    const output = join(project, "output");
    await mkdir(output);
    const pkg = { scripts: { "ipab-prebuild": "node print.cjs" } };
    await writeFile(join(project, "package.json"), JSON.stringify(pkg));
    await writeFile(
      join(project, "print.cjs"),
      `
process.stdout.write(Buffer.from([0xe2, 0x82]));
setTimeout(() => process.stdout.write(Buffer.from([0xac])), 50);
process.stderr.write(Buffer.from([0xe4, 0xb8]));
setTimeout(() => process.stderr.write(Buffer.from([0xad])), 50);
`,
    );
    let text = "";
    await runPrebuild(project, output, pkg, [], {
      diagnostic(chunk) {
        text += chunk;
      },
    });
    expect(text).toContain("€");
    expect(text).toContain("中");
    expect(text).not.toContain("\ufffd");
  }, 30_000);

  it("rejects missing hooks and unsupported package managers, and cancels only the spawned hook tree", async () => {
    await mkdir(project);
    const output = join(project, "output");
    await mkdir(output);
    for (const pkg of [
      { scripts: {} },
      { scripts: { "ipab-prebuild": "" } },
      {
        scripts: { "ipab-prebuild": "node foo" },
        packageManager: "yarn@4.0.0",
      },
      { scripts: { "ipab-prebuild": "node foo" }, packageManager: "npm@0.0.0" },
    ])
      await expect(runPrebuild(project, output, pkg, [], {})).rejects.toThrow();
    const pkg = { scripts: { "ipab-prebuild": "node wait.cjs" } };
    await writeFile(join(project, "package.json"), JSON.stringify(pkg));
    await writeFile(
      join(project, "wait.cjs"),
      'console.log("HOOK_WAITING"); setInterval(() => {}, 1000);',
    );
    const controller = new AbortController();
    await expect(
      runPrebuild(project, output, pkg, [], {
        signal: controller.signal,
        diagnostic(text) {
          if (text.includes("HOOK_WAITING"))
            controller.abort(new Error("Stop hook."));
        },
      }),
    ).rejects.toThrow("Stop hook.");
    const already = AbortSignal.abort(new Error("Already stopped."));
    await expect(
      runPrebuild(project, output, pkg, [], { signal: already }),
    ).rejects.toThrow("Already stopped.");
  }, 30_000);

  it("uses active pnpm with or without a declaration, without optional lifecycle hooks", async () => {
    await mkdir(project);
    const output = join(project, "output");
    await mkdir(output);
    const workspace = object(
      JSON.parse(
        await readFile(resolve("..", "..", "package.json"), "utf8"),
      ) as unknown,
      "workspace",
    );
    const pkg = {
      packageManager: workspace.packageManager,
      scripts: {
        "ipab-prebuild": "node write.cjs",
        "preipab-prebuild": "node missing.cjs",
        "postipab-prebuild": "node missing.cjs",
      },
    };
    await writeFile(
      join(project, "write.cjs"),
      'require("node:fs").writeFileSync(require("node:path").join(process.env.IPAB_BUILD_DIR,"marker"),"pnpm hook");',
    );
    for (const declaration of [undefined, workspace.packageManager]) {
      const current = { ...pkg, packageManager: declaration };
      await writeFile(join(project, "package.json"), JSON.stringify(current));
      await runPrebuild(project, output, current, [], {});
      expect(await readFile(join(output, "marker"), "utf8")).toBe("pnpm hook");
      expect(processes.spawn).toHaveBeenLastCalledWith(
        expect.any(String),
        expect.arrayContaining([
          "--config.manage-package-manager-versions=false",
          "--config.pm-on-fail=ignore",
          "--config.enable-pre-post-scripts=false",
        ]),
        expect.any(Object),
      );
      await unlink(join(output, "marker"));
    }
    await expect(
      runPrebuild(
        project,
        output,
        { ...pkg, packageManager: "pnpm@0.0.0" },
        [],
        {},
      ),
    ).rejects.toThrow("Project requires pnpm@0.0.0; active pnpm is");
    await expect(readFile(join(output, "marker"))).rejects.toThrow();
  }, 30_000);

  it("skips Corepack shims without executing them and finds an installed pnpm CLI", async () => {
    await mkdir(project);
    const output = join(project, "output");
    const corepack = join(project, "corepack");
    const installed = join(project, "installed");
    await mkdir(output);
    await mkdir(join(corepack, "dist"), { recursive: true });
    await mkdir(join(installed, "node_modules"), { recursive: true });
    await writeFile(
      join(corepack, "package.json"),
      JSON.stringify({ name: "corepack" }),
    );
    const shim = join(corepack, "dist", "pnpm.js");
    const marker = join(project, "corepack-ran");
    await writeFile(
      shim,
      `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "unexpected"); process.exit(1);`,
    );
    const runner = process.env.npm_execpath!;
    const workspace = object(
      JSON.parse(
        await readFile(resolve("..", "..", "package.json"), "utf8"),
      ) as unknown,
      "workspace",
    );
    const pkg = {
      scripts: { "ipab-prebuild": "node write.cjs" },
    };
    await writeFile(join(project, "package.json"), JSON.stringify(pkg));
    await writeFile(
      join(project, "write.cjs"),
      'require("node:fs").writeFileSync(require("node:path").join(process.env.IPAB_BUILD_DIR,"marker"),"pnpm hook");',
    );
    vi.stubEnv("npm_execpath", shim);
    vi.stubEnv("PATH", dirname(process.execPath));
    for (const packageManager of [undefined, workspace.packageManager]) {
      await expect(
        runPrebuild(project, output, { ...pkg, packageManager }, [], {}),
      ).rejects.toThrow("Corepack shims are not executed");
    }
    await expect(readFile(marker)).rejects.toThrow();
    if (!/\.[cm]?js$/.test(runner))
      await symlink(
        await realpath(runner),
        join(installed, process.platform === "win32" ? "pnpm.exe" : "pnpm"),
      );
    else
      await symlink(
        resolve(dirname(await realpath(runner)), ".."),
        join(installed, "node_modules", "pnpm"),
        process.platform === "win32" ? "junction" : "dir",
      );
    if (process.platform !== "win32")
      await symlink("/bin/sh", join(installed, "sh"));
    vi.stubEnv("PATH", [installed, dirname(process.execPath)].join(delimiter));
    for (const packageManager of [undefined, workspace.packageManager]) {
      await runPrebuild(project, output, { ...pkg, packageManager }, [], {});
      expect(await readFile(join(output, "marker"), "utf8")).toBe("pnpm hook");
      await unlink(join(output, "marker"));
    }
    await expect(readFile(marker)).rejects.toThrow();
  }, 30_000);
});
