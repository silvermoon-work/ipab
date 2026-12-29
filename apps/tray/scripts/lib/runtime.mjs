import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  accessSync,
  constants,
  copyFileSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, sep } from "node:path";
import { pathToFileURL } from "node:url";

const hostName = "@ipab/host";
const managedService = "dist/l1-os-service-manager.js";
const supervisorSource = "src/windows-host-supervisor.cs";

function sourcePackage(path) {
  path = realpathSync(path);
  return {
    path,
    manifest: JSON.parse(readFileSync(join(path, "package.json"), "utf8")),
  };
}

function dependencyNames(manifest) {
  return Object.keys({
    ...manifest.dependencies,
    ...manifest.peerDependencies,
    ...manifest.optionalDependencies,
  });
}

function dependencies({ path, manifest }) {
  // pnpm workspace links live inside the package; registry links live alongside
  // the real package in its virtual-store snapshot, including resolved peers.
  const parent = dirname(manifest.name.startsWith("@") ? dirname(path) : path);
  const linked = [join(path, "node_modules")];
  if (basename(parent) === "node_modules") linked.push(parent);

  const result = new Map();
  for (const name of dependencyNames(manifest)) {
    const installed = linked
      .map((directory) => join(directory, name))
      .find(existsSync);
    if (installed === undefined) {
      if (
        Object.hasOwn(manifest.optionalDependencies ?? {}, name) ||
        manifest.peerDependenciesMeta?.[name]?.optional
      ) {
        continue;
      }
      throw new Error(
        `Missing production dependency ${manifest.name} → ${name}`,
      );
    }
    const dependency = sourcePackage(installed);
    if (dependency.manifest.name !== name) {
      throw new Error(`Unexpected installed package name for ${name}`);
    }
    result.set(name, dependency);
  }
  return result;
}

function copyWorkspace(pkg, destination) {
  mkdirSync(destination, { recursive: true });
  for (const name of ["package.json", "dist"]) {
    cpSync(join(pkg.path, name), join(destination, name), { recursive: true });
  }
  if (process.platform === "win32" && pkg.manifest.name === hostName) {
    mkdirSync(join(destination, "src"));
    copyFileSync(
      join(pkg.path, supervisorSource),
      join(destination, supervisorSource),
    );
  }
}

function copyRegistry(source, output) {
  mkdirSync(output, { recursive: true });
  for (const entry of readdirSync(source, { withFileTypes: true })) {
    if (entry.name === "node_modules") continue;
    const from = join(source, entry.name);
    const to = join(output, entry.name);
    if (entry.isDirectory()) copyRegistry(from, to);
    else if (entry.isFile()) copyFileSync(from, to);
    else throw new Error(`Unexpected package file type: ${from}`);
  }
}

function requireAsset(path) {
  if (!existsSync(path) || !statSync(path).isFile()) {
    throw new Error(`Missing required Tray runtime asset: ${path}`);
  }
}

function copyProduction(roots, destination) {
  const sourceGraph = new Map();
  const hoisted = new Map();
  for (const [root, edges] of roots) {
    for (const [name, dependency] of edges) {
      const previous = hoisted.get(name);
      if (previous !== undefined && previous.path !== dependency.path) {
        throw new Error(
          `${root.manifest.name} and the other consumer resolve different ${name} instances: ` +
            `${previous.manifest.version} at ${previous.path}; ${dependency.manifest.version} at ${dependency.path}`,
        );
      }
      hoisted.set(name, dependency);
    }
  }
  // Visit all versions, including dependencies that cannot be hoisted.
  const pending = [...hoisted.values()];
  for (const pkg of pending) {
    if (sourceGraph.has(pkg.path)) continue;
    const edges = dependencies(pkg);
    sourceGraph.set(pkg.path, edges);
    for (const [name, dependency] of edges) {
      if (!hoisted.has(name)) hoisted.set(name, dependency);
      if (!sourceGraph.has(dependency.path)) pending.push(dependency);
    }
  }

  function place(pkg, name, directory, ancestors) {
    const output = join(directory, name);
    const path = pkg.path;
    if (path.includes(`${sep}node_modules${sep}`)) {
      copyRegistry(path, output);
    } else {
      copyWorkspace(pkg, output);
    }
    const nested = new Map();
    for (const [dependency, child] of sourceGraph.get(path)) {
      const resolved = ancestors
        .map((scope) => scope.get(dependency))
        .find(Boolean);
      if (resolved?.path !== child.path) nested.set(dependency, child);
    }
    if (ancestors.length >= 32) throw new Error(`Cannot materialize ${name}`);
    for (const [dependency, child] of nested) {
      place(child, dependency, join(output, "node_modules"), [
        nested,
        ...ancestors,
      ]);
    }
  }

  for (const [name, pkg] of hoisted) {
    place(pkg, name, destination, [hoisted]);
  }
  return hoisted;
}

export function fileHashes(root, directories = [""]) {
  const files = [];
  function walk(directory) {
    for (const entry of readdirSync(join(root, directory), {
      withFileTypes: true,
    })) {
      const path = join(directory, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.isFile()) files.push(path);
      else throw new Error(`Unexpected tray preview file type: ${path}`);
    }
  }
  for (const directory of directories) walk(directory);
  return Object.fromEntries(
    files.sort().map((path) => [
      path.split(sep).join("/"),
      createHash("sha256")
        .update(readFileSync(join(root, path)))
        .digest("hex"),
    ]),
  );
}

export async function copyInstallRuntime(trayDirectory, resources) {
  const cli = sourcePackage(join(trayDirectory, "..", "cli"));
  const tray = sourcePackage(trayDirectory);
  if (!existsSync(join(cli.path, "dist", "main.js"))) {
    throw new Error("Build @ipab/cli before packaging the tray preview");
  }
  const roots = [cli, tray].map((root) => [root, dependencies(root)]);
  for (const [root, edges] of roots) {
    const expected = root.manifest.dependencies?.[hostName];
    const installed = edges.get(hostName);
    if (
      installed === undefined ||
      typeof installed.manifest.version !== "string" ||
      (expected !== "workspace:*" && expected !== installed.manifest.version)
    ) {
      throw new Error(
        `${root.manifest.name} requires ${hostName} ${expected}; installed ${installed?.manifest.version} at ${installed?.path}`,
      );
    }
  }
  const host = roots[0][1].get(hostName);
  const trayHost = roots[1][1].get(hostName);
  if (host.path !== trayHost.path) {
    throw new Error(
      `CLI and Tray resolve different ${hostName} instances: ` +
        `CLI ${host.manifest.version} at ${host.path}; Tray ${trayHost.manifest.version} at ${trayHost.path}`,
    );
  }
  const kernel = dependencies(host).get("@ipab/kernel");
  if (!kernel) throw new Error(`${hostName} is missing @ipab/kernel`);
  const { resolvePlatformPackageName } = await import(
    pathToFileURL(join(kernel.path, kernel.manifest.exports["."].import)).href
  );
  const platformPackage = resolvePlatformPackageName();
  const platform = dependencies(kernel).get(platformPackage);
  if (!platform) {
    throw new Error(
      `Missing required target kernel package: ${platformPackage}`,
    );
  }
  const binary =
    process.platform === "win32" ? "ipab-kernel.exe" : "ipab-kernel";
  const kernelPath = `node_modules/${platformPackage}/bin/${binary}`;
  requireAsset(join(host.path, managedService));
  if (process.platform === "win32")
    requireAsset(join(host.path, supervisorSource));
  requireAsset(join(platform.path, "bin", binary));
  mkdirSync(resources, { recursive: true });
  const entries = ["cli", "node_modules", "runtime-manifest.json"];
  for (const entry of entries) {
    if (existsSync(join(resources, entry))) {
      throw new Error(
        `Tray runtime output already exists: ${join(resources, entry)}`,
      );
    }
  }
  const stage = mkdtempSync(join(resources, ".runtime-"));
  try {
    copyWorkspace(cli, join(stage, "cli"));
    const closure = copyProduction(roots, join(stage, "node_modules"));
    if (
      closure.get("@ipab/kernel")?.path !== kernel.path ||
      closure.get(platformPackage)?.path !== platform.path
    ) {
      throw new Error(
        `Mismatched installed target kernel package: ${platformPackage}`,
      );
    }
    const hostRoot = join(stage, "node_modules", hostName);
    const manager = join(hostRoot, managedService);
    for (const path of [
      join(stage, "cli", "dist", "main.js"),
      manager,
      ...(process.platform === "win32"
        ? [join(hostRoot, supervisorSource)]
        : []),
      join(stage, kernelPath),
    ]) {
      requireAsset(path);
    }
    accessSync(join(stage, kernelPath), constants.R_OK | constants.X_OK);
    for (const cwd of [stage, join(stage, "cli")]) {
      const url = execFileSync(
        process.execPath,
        [
          "--no-global-search-paths",
          "--input-type=module",
          "--eval",
          'process.stdout.write(import.meta.resolve("@ipab/host/managed-service"))',
        ],
        { cwd, encoding: "utf8", windowsHide: true },
      );
      if (realpathSync(new URL(url)) !== realpathSync(manager)) {
        throw new Error(
          `Unexpected Host managed-service resolution from ${cwd}: ${url}`,
        );
      }
    }
    writeFileSync(
      join(stage, "runtime-manifest.json"),
      JSON.stringify({
        platform: process.platform,
        arch: process.arch,
        kernel: kernelPath,
        files: fileHashes(stage, ["cli", "node_modules"]),
      }) + "\n",
    );
    for (const entry of entries)
      renameSync(join(stage, entry), join(resources, entry));
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

export function verifyInstallRuntime(resources) {
  // Refuse every non-builtin import outside the preview, including CJS and
  // createRequire resolution. This check cannot pass via a workspace fallback.
  const probe = `
    import { isBuiltin, registerHooks } from "node:module";
    import { realpathSync, statSync } from "node:fs";
    import { dirname, isAbsolute, join, relative, sep } from "node:path";
    import { fileURLToPath, pathToFileURL } from "node:url";
    const canonical = process.platform === "win32" ? realpathSync.native : realpathSync;
    const root = canonical(process.cwd());
    const manager = join(root, "node_modules", "@ipab", "host", "dist", "l1-os-service-manager.js");
    registerHooks({
      resolve(specifier, context, next) {
        const result = next(specifier, context);
        if (isBuiltin(result.url)) return result;
        const resolved = canonical(fileURLToPath(result.url));
        const path = relative(root, resolved);
        if (isAbsolute(path) || path === ".." || path.startsWith(".." + sep)) {
          throw new Error("External tray resolution: " + result.url);
        }
        if (specifier === "@ipab/host/managed-service" && resolved !== manager) {
          throw new Error("Unexpected Host manager");
        }
        return result;
      }
    });
    const { runtimeInputs } = await import("./dist/runtime.js");
    const { entry, kernelBin } = await runtimeInputs();
    await import("./dist/bridge.js");
    await import("@ipab/host/managed-service");
    const { resolveKernelBinaryPath } = await import("@ipab/kernel");
    if (canonical(resolveKernelBinaryPath({ env: {} })) !== kernelBin) {
      throw new Error("Mismatched packaged kernel");
    }
    if (process.platform === "win32") {
      const { compileWindowsSupervisor } = await import(
        pathToFileURL(join(dirname(manager), "l1-os-service-native.js")).href
      );
      const output = join(dirname(root), "probe-supervisor.exe");
      await compileWindowsSupervisor(output);
      if (statSync(output).size === 0) throw new Error("Empty Windows supervisor");
    }
    process.argv = [process.execPath, entry, "--help"];
    await import(pathToFileURL(entry).href);
  `;
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) => !/^NODE_/i.test(key)),
  );
  const isolated =
    process.platform === "win32"
      ? mkdtempSync(join(tmpdir(), "ipab-tray-runtime-"))
      : undefined;
  try {
    const cwd = isolated === undefined ? resources : join(isolated, "preview");
    if (isolated !== undefined) cpSync(resources, cwd, { recursive: true });
    execFileSync(
      process.execPath,
      ["--no-global-search-paths", "--input-type=module", "--eval", probe],
      { cwd, env, windowsHide: true },
    );
    if (isolated !== undefined) {
      console.log("Windows Host supervisor compiled from isolated preview");
    }
  } finally {
    if (isolated !== undefined)
      rmSync(isolated, { recursive: true, force: true });
  }
}
