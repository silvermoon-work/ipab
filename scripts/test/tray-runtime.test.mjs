import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createServer } from "node:http";
import {
  access,
  copyFile,
  mkdir,
  mkdtemp,
  readFile,
  readdir,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { parseAllDocuments } from "yaml";
import { copyInstallRuntime } from "../../apps/tray/scripts/lib/runtime.mjs";

const exec = promisify(execFile);
const workspace = fileURLToPath(new URL("../../", import.meta.url));

async function manifest(path) {
  return JSON.parse(await readFile(join(path, "package.json"), "utf8"));
}

async function lockForImporter(root, importer) {
  const documents = parseAllDocuments(
    await readFile(join(root, "pnpm-lock.yaml"), "utf8"),
  ).map((document) => {
    assert.deepEqual(document.errors, []);
    return document.toJS();
  });
  const matches = documents.filter((lock) => lock.importers?.[importer]);
  assert.equal(
    matches.length,
    1,
    `Expected one lockfile document for ${importer}`,
  );
  return matches[0];
}

async function withHidden(path, run) {
  const hidden = `${path}.hidden`;
  await rename(path, hidden);
  try {
    await run();
  } finally {
    await rename(hidden, path);
  }
}

test(
  "Windows workspace preview rejects a missing Host supervisor before writing a manifest",
  { skip: process.platform !== "win32" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "ipab-tray-missing-source-"));
    try {
      const cli = join(root, "apps", "cli");
      const tray = join(root, "apps", "tray");
      const host = join(root, "packages", "host");
      const kernel = join(root, "packages", "kernel");
      const native = join(
        root,
        "node_modules",
        "@ipab",
        "kernel-win32-fixture",
      );
      const mkPackage = async (path, name, extra) => {
        await mkdir(join(path, "dist"), { recursive: true });
        await writeFile(
          join(path, "package.json"),
          JSON.stringify({
            name,
            version: "0.0.0",
            type: "module",
            ...extra,
          }),
        );
      };
      for (const [path, name] of [
        [cli, "@ipab/cli"],
        [tray, "@ipab/tray"],
      ]) {
        await mkPackage(path, name, {
          dependencies: { "@ipab/host": "workspace:*" },
        });
      }
      await mkPackage(host, "@ipab/host", {
        dependencies: { "@ipab/kernel": "0.0.0" },
        exports: { "./managed-service": "./dist/l1-os-service-manager.js" },
      });
      await mkPackage(kernel, "@ipab/kernel", {
        exports: { ".": { import: "./dist/index.js" } },
        optionalDependencies: { "@ipab/kernel-win32-fixture": "0.0.0" },
      });
      await mkPackage(native, "@ipab/kernel-win32-fixture");
      const link = async (from, name, to) => {
        const path = join(from, "node_modules", name);
        await mkdir(dirname(path), { recursive: true });
        await symlink(to, path, "junction");
      };
      await Promise.all([
        link(cli, "@ipab/host", host),
        link(tray, "@ipab/host", host),
        link(host, "@ipab/kernel", kernel),
        link(kernel, "@ipab/kernel-win32-fixture", native),
        writeFile(join(cli, "dist", "main.js"), ""),
        writeFile(join(host, "dist", "l1-os-service-manager.js"), ""),
        writeFile(
          join(kernel, "dist", "index.js"),
          'export const resolvePlatformPackageName = () => "@ipab/kernel-win32-fixture";',
        ),
      ]);
      await mkdir(join(native, "bin"));
      await writeFile(join(native, "bin", "ipab-kernel.exe"), "not executed");
      const output = join(root, "preview");
      await assert.rejects(copyInstallRuntime(tray, output), {
        message: `Missing required Tray runtime asset: ${join(host, "src", "windows-host-supervisor.cs")}`,
      });
      await assert.rejects(access(join(output, "runtime-manifest.json")), {
        code: "ENOENT",
      });
      await mkdir(join(host, "src"));
      await writeFile(
        join(host, "src", "windows-host-supervisor.cs"),
        "// fixture\n",
      );
      await copyInstallRuntime(tray, output);
      assert.equal(
        await readFile(
          join(
            output,
            "node_modules",
            "@ipab",
            "host",
            "src",
            "windows-host-supervisor.cs",
          ),
          "utf8",
        ),
        "// fixture\n",
      );
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);

test(
  "Tray runtime uses one Host from a real isolated registry installation",
  {
    timeout: 240_000,
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "ipab-tray-registry-"));
    const install = join(root, "install");
    const output = join(root, "preview");
    const cli = join(install, "cli");
    const tray = join(install, "tray");
    const archives = join(root, "archives");
    const home = join(root, "home");
    const entries = new Map();
    const downloads = new Set();
    const registry = createServer((request, response) => {
      const path = decodeURIComponent(
        new URL(request.url, "http://localhost").pathname,
      );
      const tarball = entries.get(path)?.bytes;
      const entry = entries.get(path);
      if (request.method !== "GET") {
        response.writeHead(405).end();
      } else if (tarball) {
        downloads.add(path);
        response
          .writeHead(200, { "content-type": "application/octet-stream" })
          .end(tarball);
      } else if (entry) {
        response
          .writeHead(200, { "content-type": "application/json" })
          .end(JSON.stringify(entry.metadata));
      } else {
        response
          .writeHead(302, {
            location: new URL(request.url, "https://registry.npmjs.org").href,
          })
          .end();
      }
    });
    try {
      await Promise.all(
        [archives, cli, tray, home].map((dir) =>
          mkdir(dir, { recursive: true }),
        ),
      );
      const env = {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) =>
            /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC)$/i.test(name),
          ),
        ),
        CI: "true",
        HOME: home,
        USERPROFILE: home,
        APPDATA: join(home, "app-data"),
        LOCALAPPDATA: join(home, "local-app-data"),
        XDG_CONFIG_HOME: join(home, "config"),
        XDG_STATE_HOME: join(home, "state"),
        TEMP: root,
        TMP: root,
        TMPDIR: root,
        npm_config_userconfig: join(root, "npmrc"),
        npm_config_globalconfig: join(root, "npmrc"),
      };
      await writeFile(join(root, "npmrc"), "");
      const pnpm = (command, cwd) =>
        exec(
          process.platform === "win32"
            ? (process.env.ComSpec ?? "cmd.exe")
            : "pnpm",
          process.platform === "win32"
            ? ["/d", "/s", "/c", "pnpm", ...command]
            : command,
          { cwd, env, windowsHide: true, timeout: 150_000 },
        );
      const tar = (args, cwd) =>
        exec("tar", args, { cwd, env, windowsHide: true, timeout: 30_000 });
      await new Promise((resolve, reject) => {
        registry.once("error", reject);
        registry.listen(0, "127.0.0.1", resolve);
      });
      const origin = `http://127.0.0.1:${registry.address().port}`;
      const versions = {};
      for (const directory of [
        "packages/host-client",
        "packages/host",
        "apps/cli",
      ]) {
        const source = join(workspace, directory);
        const { name, version } = await manifest(source);
        const filename = `${name.slice(1).replace("/", "-")}-${version}.tgz`;
        await pnpm(["pack", "--pack-destination", archives], source);
        const archive = join(archives, filename);
        const { stdout } = await tar(
          ["-xOf", archive, "package/package.json"],
          archives,
        );
        const packed = JSON.parse(stdout);
        versions[name] = version;
        if (name === "@ipab/cli") {
          await tar(["-xf", archive, "--strip-components=1"], cli);
          await writeFile(
            join(cli, "package.json"),
            JSON.stringify({
              ...packed,
              scripts: {},
              devDependencies: {},
            }),
          );
        }
        const bytes = await readFile(archive);
        const tarPath = `/tarballs/${filename}`;
        entries.set(tarPath, { bytes });
        entries.set(`/${name}`, {
          metadata: {
            name,
            "dist-tags": { latest: version },
            versions: {
              [version]: {
                ...packed,
                dist: {
                  tarball: `${origin}${tarPath}`,
                  integrity: `sha512-${createHash("sha512").update(bytes).digest("base64")}`,
                },
              },
            },
            time: { [version]: new Date().toISOString() },
          },
        });
      }
      const trayManifest = await manifest(join(workspace, "apps", "tray"));
      await writeFile(
        join(tray, "package.json"),
        JSON.stringify({
          name: trayManifest.name,
          private: true,
          dependencies: Object.fromEntries(
            Object.entries(trayManifest.dependencies).map(
              ([name, specifier]) => [
                name,
                specifier === "workspace:*" ? versions[name] : specifier,
              ],
            ),
          ),
        }),
      );
      await writeFile(
        join(install, "package.json"),
        JSON.stringify({
          private: true,
          packageManager: (await manifest(workspace)).packageManager,
        }),
      );
      const consumer = join(install, "consumer");
      await mkdir(consumer);
      await writeFile(
        join(consumer, "package.json"),
        JSON.stringify({
          private: true,
          dependencies: { "@ipab/cli": versions["@ipab/cli"] },
        }),
      );
      await writeFile(
        join(install, "pnpm-workspace.yaml"),
        "packages: [cli, tray, consumer]\nlinkWorkspacePackages: false\nnodeLinker: isolated\nminimumReleaseAgeExclude: ['@ipab/host', '@ipab/host-client', '@ipab/cli']\n",
      );
      await writeFile(
        join(install, ".npmrc"),
        `@ipab:registry=${origin}/\nregistry=https://registry.npmjs.org/\n`,
      );
      await pnpm(
        ["install", "--ignore-scripts", "--store-dir", join(root, "store")],
        install,
      );
      assert.equal(
        downloads.size,
        3,
        "All candidate packages must be fetched from the registry",
      );
      const cliHost = await realpath(
        join(cli, "node_modules", "@ipab", "host"),
      );
      const trayLink = join(tray, "node_modules", "@ipab", "host");
      assert.equal(cliHost, await realpath(trayLink));
      assert.match(cliHost, /[/\\]node_modules[/\\]\.pnpm[/\\]/);
      await assert.rejects(
        access(join(install, "node_modules", "@ipab", "host")),
        { code: "ENOENT" },
      );
      await assert.rejects(
        access(join(consumer, "node_modules", "@ipab", "host")),
        { code: "ENOENT" },
      );
      const installedCli = await realpath(
        join(consumer, "node_modules", "@ipab", "cli"),
      );
      const runNode = (args, cwd) =>
        exec(process.execPath, args, {
          cwd,
          env,
          windowsHide: true,
          timeout: 30_000,
        });
      const isolatedEnv = {
        ...env,
        IPAB_REMOTES_PATH: join(root, "no-remotes.json"),
      };
      const remoteList = await exec(
        process.execPath,
        [
          join(installedCli, (await manifest(installedCli)).bin.ipab),
          "remote",
          "list",
          "--json",
        ],
        { cwd: consumer, env: isolatedEnv, windowsHide: true, timeout: 30_000 },
      );
      assert.deepEqual(JSON.parse(remoteList.stdout), { remotes: [] });
      const { stdout: resolvedHost } = await runNode(
        [
          "--input-type=module",
          "--eval",
          'console.log(import.meta.resolve("@ipab/host/gateway-client"))',
        ],
        installedCli,
      );
      assert.equal(
        await realpath(new URL(resolvedHost.trim())),
        join(cliHost, "dist", "gateway-client.js"),
      );

      const installLock = await lockForImporter(install, "consumer");
      const repoLock = await lockForImporter(workspace, "packages/host");
      const virtualStore = await realpath(
        join(install, "node_modules", ".pnpm"),
      );
      assert.deepEqual(
        Object.keys(installLock.importers.consumer.dependencies),
        ["@ipab/cli"],
      );
      const proveRegistryEdge = async (parent, name, expected) => {
        const parentName = (await manifest(parent)).name;
        const parentModules = dirname(dirname(parent));
        assert.equal(parentModules.split(sep).at(-1), "node_modules");
        const installed = await realpath(join(parentModules, name));
        const installedPath = relative(virtualStore, installed);
        assert.ok(
          installedPath &&
            !isAbsolute(installedPath) &&
            installedPath !== ".." &&
            !installedPath.startsWith(`..${sep}`),
        );
        const { name: actualName, version } = await manifest(installed);
        assert.equal(actualName, name);
        assert.equal(version, expected);
        const key = `${name}@${version}`;
        const resolution = installLock.packages[key].resolution;
        const candidate = entries.get(`/${name}`)?.metadata?.versions[version]
          ?.dist;
        const source = candidate
          ? candidate.tarball
          : `https://registry.npmjs.org/${name}/-/${name.split("/").at(-1)}-${version}.tgz`;
        assert.equal(
          resolution.integrity,
          candidate?.integrity ?? repoLock.packages[key]?.resolution.integrity,
        );
        assert.match(resolution.integrity, /^sha512-/);
        if (candidate) {
          assert.equal(resolution.tarball, source);
          assert.ok(downloads.has(new URL(source).pathname));
        } else if (resolution.tarball !== undefined) {
          assert.equal(resolution.tarball, source);
        }
        console.log(
          `${parentName} → ${key} | ${installedPath} | ${source} | ${resolution.integrity}`,
        );
        return installed;
      };
      const cliDeps = (await manifest(installedCli)).dependencies;
      const resolvedCliHost = await proveRegistryEdge(
        installedCli,
        "@ipab/host",
        cliDeps["@ipab/host"],
      );
      assert.equal(resolvedCliHost, cliHost);
      const cliHostClient = await proveRegistryEdge(
        installedCli,
        "@ipab/host-client",
        cliDeps["@ipab/host-client"],
      );
      const hostDeps = (await manifest(resolvedCliHost)).dependencies;
      assert.equal(
        await proveRegistryEdge(
          resolvedCliHost,
          "@ipab/host-client",
          hostDeps["@ipab/host-client"],
        ),
        cliHostClient,
      );
      const kernel = await proveRegistryEdge(
        resolvedCliHost,
        "@ipab/kernel",
        hostDeps["@ipab/kernel"],
      );
      await proveRegistryEdge(
        resolvedCliHost,
        "@ipab/kernel-client",
        hostDeps["@ipab/kernel-client"],
      );
      const kernelPackage = await manifest(kernel);
      const { stdout: platformName } = await runNode(
        [
          "--input-type=module",
          "--eval",
          'import { resolvePlatformPackageName } from "@ipab/kernel"; console.log(resolvePlatformPackageName());',
        ],
        resolvedCliHost,
      );
      const packageName = platformName.trim();
      const native = await proveRegistryEdge(
        kernel,
        packageName,
        kernelPackage.optionalDependencies[packageName],
      );

      const probe = join(installedCli, "consumer.mts");
      await writeFile(
        probe,
        `
        import { addRemote, createRemoteWorkbenchConnector, getRemote, listRemotes,
          probeRemoteHost, removeRemote, type RemoteAliasEntry, type ResolveRemoteOptions }
          from "@ipab/host/gateway-client";
        import { importGatewayIdentity, initGatewayIdentity, rotateGatewayIdentity, sanitizeEd25519PublicJwk,
          showGatewayIdentity, validateLocalVerifiedProjection, type GatewayIdentitySummary,
          type ImportGatewayIdentityOptions, type InitGatewayIdentityOptions, type LocalVerifiedProjection }
          from "@ipab/host/gateway-identity";
        export const client = { addRemote, createRemoteWorkbenchConnector, getRemote,
          listRemotes, probeRemoteHost, removeRemote };
        export const identity = { importGatewayIdentity, initGatewayIdentity, rotateGatewayIdentity,
          sanitizeEd25519PublicJwk, showGatewayIdentity, validateLocalVerifiedProjection };
        export type Contracts = [RemoteAliasEntry, ResolveRemoteOptions, GatewayIdentitySummary,
          ImportGatewayIdentityOptions, InitGatewayIdentityOptions, LocalVerifiedProjection];
      `,
      );
      const toolRequire = createRequire(join(workspace, "package.json"));
      await runNode(
        [
          toolRequire.resolve("typescript/bin/tsc"),
          "--strict",
          "--skipLibCheck",
          "false",
          "--noEmit",
          "--module",
          "NodeNext",
          "--target",
          "ES2022",
          "--typeRoots",
          join(workspace, "node_modules", "@types"),
          "--types",
          "node",
          probe,
        ],
        consumer,
      );

      await copyInstallRuntime(tray, output);
      const inventory = JSON.parse(
        await readFile(join(output, "runtime-manifest.json"), "utf8"),
      );
      const checkMissing = (path, error) =>
        withHidden(path, async () => {
          const rejected = join(root, "rejected");
          await assert.rejects(copyInstallRuntime(tray, rejected), error);
          await assert.rejects(
            access(join(rejected, "runtime-manifest.json")),
            { code: "ENOENT" },
          );
        });
      await checkMissing(
        join(cliHost, "dist", "l1-os-service-manager.js"),
        /Missing required Tray runtime asset/,
      );
      if (process.platform === "win32") {
        await checkMissing(
          join(cliHost, "src", "windows-host-supervisor.cs"),
          /Missing required Tray runtime asset/,
        );
      }
      assert.equal(
        inventory.kernel.split("/").slice(1, 3).join("/"),
        packageName,
      );
      await checkMissing(
        join(native, ...inventory.kernel.split("/").slice(3)),
        /Missing required Tray runtime asset/,
      );
      await withHidden(trayLink, async () => {
        const alternate = join(root, "alternate");
        await mkdir(alternate);
        const packed = await manifest(cliHost);
        await writeFile(
          join(alternate, "package.json"),
          JSON.stringify(packed),
        );
        await symlink(alternate, trayLink, "junction");
        try {
          await assert.rejects(
            copyInstallRuntime(tray, join(root, "same-version")),
            /resolve different @ipab\/host instances/,
          );
          await writeFile(
            join(alternate, "package.json"),
            JSON.stringify({ ...packed, version: "0.0.0" }),
          );
          await assert.rejects(
            copyInstallRuntime(tray, join(root, "wrong-version")),
            /installed 0\.0\.0/,
          );
        } finally {
          await rm(trayLink);
        }
      });
      const runtime = join(workspace, "apps", "tray", "dist");
      await mkdir(join(output, "dist"));
      for (const file of (await readdir(runtime)).filter((name) =>
        name.endsWith(".js"),
      )) {
        await copyFile(join(runtime, file), join(output, "dist", file));
      }
      await writeFile(join(output, "package.json"), '{"type":"module"}\n');
      await writeFile(
        join(output, "node-path.txt"),
        `${realpathSync.native(process.execPath)}\n`,
      );
      await writeFile(join(output, "node-version.txt"), `${process.version}\n`);
      await withHidden(install, async () => {
        const runtimeModule = new URL(
          "../../apps/tray/scripts/lib/runtime.mjs",
          import.meta.url,
        ).href;
        const verify = () =>
          runNode(
            [
              "--input-type=module",
              "--eval",
              `import { verifyInstallRuntime } from ${JSON.stringify(runtimeModule)}; verifyInstallRuntime(process.cwd());`,
            ],
            output,
          );
        const verified = await verify();
        if (process.platform === "win32") {
          assert.match(
            verified.stdout,
            /Windows Host supervisor compiled from isolated preview/,
          );
          console.log(verified.stdout.trim());
        }
        const stateDir = join(root, "unregistered-state");
        const registrationDir = join(root, "unregistered-service");
        await runNode(
          [
            "--input-type=module",
            "--eval",
            'import { ensureSecureDirectory } from "@ipab/host-client"; await ensureSecureDirectory(process.argv[1]);',
            registrationDir,
          ],
          output,
        );
        await assert.rejects(
          runNode(
            [
              join(output, "cli", "dist", "main.js"),
              "host",
              "run",
              "--managed-generation",
              "unregistered",
              "--state-dir",
              stateDir,
              "--json",
            ],
            registrationDir,
          ),
          { code: 1, stdout: /"code":"CONFLICT"/ },
        );
        await assert.rejects(access(stateDir), { code: "ENOENT" });
        await writeFile(join(output, "cli", "dist", "main.js"), "modified");
        await assert.rejects(verify(), { stderr: /Modified runtime file/ });
      });
    } finally {
      registry.closeAllConnections();
      await new Promise((resolve) => registry.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  },
);
