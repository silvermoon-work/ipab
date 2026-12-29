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
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import {
  copyInstallRuntime,
  verifyInstallRuntime,
} from "../../apps/tray/scripts/lib/runtime.mjs";

const exec = promisify(execFile);
const workspace = fileURLToPath(new URL("../../", import.meta.url));

async function manifest(path) {
  return JSON.parse(await readFile(join(path, "package.json"), "utf8"));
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
        [archives, cli, tray].map((dir) => mkdir(dir, { recursive: true })),
      );
      const env = {
        ...Object.fromEntries(
          Object.entries(process.env).filter(([name]) =>
            /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|HOME|USERPROFILE|APPDATA|LOCALAPPDATA)$/i.test(
              name,
            ),
          ),
        ),
        CI: "true",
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

      const probe = join(tray, "consumer.mts");
      await writeFile(
        probe,
        `
        import { getRemote, type RemoteAliasEntry, type ResolveRemoteOptions }
          from "@ipab/host/gateway-client";
        import { showGatewayIdentity, type GatewayIdentitySummary }
          from "@ipab/host/gateway-identity";
        export async function check(options: ResolveRemoteOptions): Promise<
          [RemoteAliasEntry | null, GatewayIdentitySummary]
        > {
          return [await getRemote("lab"), await showGatewayIdentity({ alias: options.descriptor.name })];
        }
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
        tray,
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
      const packageName = inventory.kernel.split("/").slice(1, 3).join("/");
      const kernel = await realpath(
        join(dirname(dirname(cliHost)), "@ipab", "kernel"),
      );
      const native = await realpath(
        join(dirname(dirname(kernel)), packageName),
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
        verifyInstallRuntime(output);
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
        assert.throws(
          () => verifyInstallRuntime(output),
          /Modified runtime file/,
        );
      });
    } finally {
      registry.closeAllConnections();
      await new Promise((resolve) => registry.close(resolve));
      await rm(root, { recursive: true, force: true });
    }
  },
);
