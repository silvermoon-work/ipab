import assert from "node:assert/strict";
import { execFile, spawn, spawnSync } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  randomUUID,
  sign as cryptoSign,
} from "node:crypto";
import {
  access,
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import { dirname, join, relative, sep } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

const traceHook = `
  import fs from "node:fs";
  import fsPromises from "node:fs/promises";
  import children from "node:child_process";
  import { appendFileSync, realpathSync } from "node:fs";
  import { registerHooks, syncBuiltinESMExports } from "node:module";
  import { Server, Socket } from "node:net";
  import { resolve, sep } from "node:path";
  import { fileURLToPath } from "node:url";
  const record = (event) => appendFileSync(
    process.env.IPAB_SMOKE_LOAD_TRACE, JSON.stringify(event) + "\\n",
  );
  const nativeRealpath = realpathSync.native;
  const connect = Socket.prototype.connect;
  Socket.prototype.connect = function (...args) {
    const raw = Array.isArray(args[0]) ? args[0][0] : args[0];
    const ipcPath = typeof raw === "string" ? raw : raw?.path;
    if (ipcPath) record({ ipcPath });
    else record({ tcpConnect: true });
    return Reflect.apply(connect, this, args);
  };
  const watch = (object, key, inspect) => {
    const original = object[key];
    object[key] = Object.assign(function (...args) {
      inspect(args);
      return Reflect.apply(original, this, args);
    }, original);
  };
  watch(Server.prototype, "listen", () => record({ listen: true }));
  for (const key of ["spawn", "spawnSync", "exec", "execSync", "execFile", "execFileSync", "fork"]) {
    watch(children, key, () => record({ child: true }));
  }
  const credentials = resolve(process.env.IPAB_GATEWAY_CREDENTIALS_DIR);
  const inspectPath = ([input]) => {
    if (typeof input !== "string" && !(input instanceof URL)) return;
    const path = resolve(input instanceof URL ? fileURLToPath(input) : input);
    if (path === credentials || path.startsWith(credentials + sep)) record({ credentials: true });
  };
  for (const key of ["access", "lstat", "open", "readFile", "readdir", "readlink", "realpath", "stat"]) {
    watch(fs, key, inspectPath);
    watch(fs, key + "Sync", inspectPath);
    watch(fsPromises, key, inspectPath);
  }
  for (const key of ["existsSync", "createReadStream"]) watch(fs, key, inspectPath);
  syncBuiltinESMExports();
  registerHooks({
    resolve(specifier, context, next) {
      const { parentURL } = context;
      const result = next(specifier, context);
      record({ specifier, parentURL, url: result.url });
      return result;
    },
    load(url, context, next) {
      const result = next(url, context);
      record({ loaded: url.startsWith("file:") ? nativeRealpath(fileURLToPath(url)) : url });
      return result;
    },
  });
`;

async function resolveInstalledExport(
  consumerDir,
  installedNodeModules,
  specifier,
) {
  const result = spawnSync(
    process.execPath,
    [
      "--input-type=module",
      "--eval",
      "process.stdout.write(import.meta.resolve(process.argv[1]))",
      "--",
      specifier,
    ],
    {
      cwd: consumerDir,
      encoding: "utf8",
      shell: false,
      timeout: 30_000,
    },
  );
  if (result.error) throw result.error;
  assert.equal(result.status, 0, result.stderr);
  const resolvedUrl = new URL(result.stdout.trim());
  assert.equal(
    resolvedUrl.protocol,
    "file:",
    `${specifier} must resolve to a file: URL`,
  );
  assert.ok(
    (await realpath(resolvedUrl)).startsWith(`${installedNodeModules}${sep}`),
    `${specifier} must resolve inside the isolated installed consumer`,
  );
  return resolvedUrl;
}

const names = JSON.parse(await readFile("smoke-packages.json", "utf8"));
assert.deepEqual([...names].sort(), [
  "@ipab/cli",
  "@ipab/host",
  "@ipab/host-client",
]);
const installedNodeModules = await realpath("node_modules");
const cliPackageDir = await realpath(join("node_modules", "@ipab/cli"));
const cliManifest = JSON.parse(
  await readFile(join(cliPackageDir, "package.json"), "utf8"),
);
const cliRequire = createRequire(join(cliPackageDir, "package.json"));
const resolveFrom = (consumer, specifier) =>
  resolveInstalledExport(consumer, installedNodeModules, specifier);
const hostManifestUrl = await resolveFrom(
  cliPackageDir,
  "@ipab/host/package.json",
);
const hostPackageDir = dirname(await realpath(hostManifestUrl));
const hostClientManifestUrl = await resolveFrom(
  cliPackageDir,
  "@ipab/host-client/package.json",
);
const hostClientPackageDir = dirname(await realpath(hostClientManifestUrl));
assert.equal(
  (await resolveFrom(hostPackageDir, "@ipab/host-client/package.json")).href,
  hostClientManifestUrl.href,
);

async function assertLoadTrace(
  log,
  { cli = false, surface, localEndpoint, localIpc = false, pure = false } = {},
) {
  const events = (await readFile(log, "utf8"))
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line));
  const loaded = events.flatMap((event) =>
    event.loaded ? [event.loaded] : [],
  );
  const within = (dir, path) => path.startsWith(`${dir}${sep}`);
  const hostFiles = loaded.filter((path) => within(hostPackageDir, path));
  if (cli) assert.ok(loaded.includes(join(cliPackageDir, "dist", "main.js")));
  const ipc = events.flatMap(({ ipcPath }) => (ipcPath ? [ipcPath] : []));
  if (localIpc) {
    assert.ok(loaded.some((path) => within(hostClientPackageDir, path)));
    assert.ok(ipc.includes(localEndpoint), "Expected local IPC was not used");
  } else {
    assert.deepEqual(ipc, [], "Command attempted local IPC");
  }
  if (pure) {
    assert.ok(
      !events.some(
        ({ credentials, child, listen, tcpConnect }) =>
          credentials || child || listen || tcpConnect,
      ),
      "Import performed credential I/O, started a process, or used a socket",
    );
  }
  if (!surface) {
    assert.deepEqual(hostFiles, [], "Local client must not load any Host file");
    return;
  }
  if (surface === "managed") {
    assert.ok(
      hostFiles.includes(
        join(hostPackageDir, "dist", "l1-os-service-manager.js"),
      ),
      "Management probe did not observe the Host manager",
    );
    return;
  }
  const entry = join(hostPackageDir, "dist", `gateway-${surface}.js`);
  assert.ok(hostFiles.includes(entry), `Missing Gateway ${surface} load`);
  const leaves = new Set(
    (surface === "client"
      ? [
          "client",
          "directory",
          "identity",
          "remote-transport",
          "remotes",
          "spawn-helper",
          "tls-client",
        ]
      : ["identity", "directory", "spawn-helper"]
    ).map((name) =>
      join(hostPackageDir, "dist", "internal", "gateway", `${name}.js`),
    ),
  );
  assert.ok(hostFiles.length > 1);
  for (const path of hostFiles) {
    assert.ok(
      path === entry || leaves.has(path),
      `Unexpected Host load: ${relative(hostPackageDir, path)}`,
    );
  }
  assert.ok(
    !events.some(
      ({ specifier, loaded: path }) =>
        [
          "#gateway",
          "@ipab/host",
          "@ipab/host/gateway",
          "node:sqlite",
          "sqlite",
        ].includes(specifier) ||
        /^@ipab\/kernel(?:[-/]|$)/.test(specifier ?? "") ||
        path === "node:sqlite" ||
        /[/\\]@ipab[/\\]kernel(?:[-/\\]|$)/.test(path ?? ""),
    ),
    "Gateway client or identity resolved a forbidden runtime",
  );
}

async function assertGatewayMaps() {
  const dist = join(hostPackageDir, "dist");
  const embedded = join(dist, "internal", "gateway");
  const queue = [
    join(dist, "gateway-client.js"),
    join(dist, "gateway-identity.js"),
    ...["index.js", "client.js", "identity.js"].map((file) =>
      join(embedded, file),
    ),
    ...(await readdir(embedded))
      .filter((file) => /\.(?:js|d\.ts)(?:\.map)?$/.test(file))
      .map((file) =>
        join(embedded, file.replace(/\.(?:js|d\.ts)(?:\.map)?$/, ".js")),
      ),
  ];
  const checked = new Set();
  for (const js of queue) {
    if (checked.has(js)) continue;
    checked.add(js);
    for (const file of [js, js.replace(/\.js$/, ".d.ts")]) {
      const code = await readFile(file, "utf8");
      const mapName = `${file.split(sep).at(-1)}.map`;
      assert.equal(
        code.trimEnd().split("\n").at(-1),
        `//# sourceMappingURL=${mapName}`,
      );
      const map = JSON.parse(await readFile(`${file}.map`, "utf8"));
      assert.equal(map.file, file.split(sep).at(-1));
      assert.equal(map.sources?.length, 1, file);
      const sourceFile = js.startsWith(`${embedded}${sep}`)
        ? join(
            dist,
            "internal",
            "src",
            relative(embedded, js).replace(/\.js$/, ".ts"),
          )
        : join(
            hostPackageDir,
            "src",
            relative(dist, js).replace(/\.js$/, ".ts"),
          );
      if (file.endsWith(".js")) {
        assert.equal(map.sourcesContent?.length, map.sources.length, file);
      }
      for (const [i, source] of map.sources.entries()) {
        const path = await realpath(
          join(dirname(file), map.sourceRoot ?? "", source),
        );
        assert.ok(path.startsWith(`${hostPackageDir}${sep}`), path);
        assert.equal(path, await realpath(sourceFile));
        const text = await readFile(path, "utf8");
        if (file.endsWith(".js"))
          assert.equal(map.sourcesContent[i], text, path);
      }
      if (js.startsWith(`${embedded}${sep}`)) {
        for (const [, specifier] of code.matchAll(
          /(?:\bfrom\s*|\bimport\s*\(?\s*)["'](\.[^"']+\.js)["']/g,
        )) {
          queue.push(join(dirname(file), specifier));
        }
      }
    }
  }
  console.log(
    `Gateway maps: ${checked.size} runtime/declaration pairs verified`,
  );
}
assert.equal(cliManifest.dependencies["@ipab/app-sdk"], undefined);
assert.equal(
  cliManifest.dependencies["@ipab/kernel"],
  undefined,
  "@ipab/cli must not directly depend on @ipab/kernel",
);
assert.equal(
  cliManifest.dependencies["@ipab/kernel-client"],
  undefined,
  "@ipab/cli must not directly depend on @ipab/kernel-client",
);
assert.equal(
  typeof cliManifest.dependencies?.["@ipld/car"],
  "string",
  "@ipab/cli must directly declare @ipld/car in dependencies",
);
assert.ok(
  cliManifest.dependencies["@ipld/car"].length > 0,
  "@ipab/cli @ipld/car dependency range must be non-empty",
);
const hostClientManifest = JSON.parse(
  await readFile(hostClientManifestUrl, "utf8"),
);
assert.equal(
  hostClientManifest.dependencies?.["@ipab/kernel"],
  undefined,
  "@ipab/host-client must not depend on @ipab/kernel",
);
assert.equal(
  hostClientManifest.dependencies?.["@ipab/kernel-client"],
  undefined,
  "@ipab/host-client must not depend on @ipab/kernel-client",
);
assert.equal(
  hostClientManifest.dependencies?.["@ipab/host"],
  undefined,
  "@ipab/host-client must not depend on @ipab/host",
);
assert.equal(
  hostClientManifest.version,
  cliManifest.dependencies["@ipab/host-client"],
  "@ipab/cli must declare exact installed @ipab/host-client version",
);
const hostManifest = JSON.parse(await readFile(hostManifestUrl, "utf8"));
assert.equal(
  hostManifest.version,
  cliManifest.dependencies["@ipab/host"],
  "@ipab/cli must declare exact installed @ipab/host version",
);
assert.equal(
  hostClientManifest.version,
  hostManifest.dependencies?.["@ipab/host-client"],
  "@ipab/host must declare exact installed @ipab/host-client version",
);
assert.equal(
  typeof hostManifest.dependencies?.["@ipab/kernel"],
  "string",
  "@ipab/host must declare @ipab/kernel in dependencies",
);
assert.equal(
  typeof hostManifest.dependencies?.["@ipab/kernel-client"],
  "string",
  "@ipab/host must declare @ipab/kernel-client in dependencies",
);
for (const name of ["@ipab/kernel", "@ipab/kernel-client"]) {
  const entryUrl = await resolveFrom(hostPackageDir, name);
  const packageDir = dirname(dirname(await realpath(entryUrl)));
  const installed = JSON.parse(
    await readFile(join(packageDir, "package.json"), "utf8"),
  );
  assert.equal(installed.name, name);
  assert.equal(installed.version, hostManifest.dependencies[name]);
  if (name === "@ipab/kernel") {
    const kernel = await import(entryUrl.href);
    const platform = kernel.resolvePlatformPackageName();
    const nativeManifest = await resolveFrom(
      packageDir,
      `${platform}/package.json`,
    );
    const native = JSON.parse(await readFile(nativeManifest, "utf8"));
    assert.equal(native.name, platform);
    assert.equal(native.version, installed.optionalDependencies[platform]);
    const executable = await realpath(
      kernel.resolveKernelBinaryPath({ env: {} }),
    );
    assert.ok(
      executable.startsWith(`${dirname(await realpath(nativeManifest))}${sep}`),
    );
    console.log(
      `Kernel smoke: ${name}@${installed.version} → ${native.name}@${native.version}`,
    );
  }
}
const protocolManifestUrl = pathToFileURL(
  cliRequire.resolve("@ipab/app-protocol/package.json"),
);
assert.ok(
  (await realpath(protocolManifestUrl)).startsWith(
    `${installedNodeModules}${sep}`,
  ),
  "Layer 0 must resolve inside the isolated installed consumer",
);
const protocolManifest = JSON.parse(
  await readFile(protocolManifestUrl, "utf8"),
);
assert.equal(
  protocolManifest.version,
  cliManifest.dependencies["@ipab/app-protocol"],
);
for (const field of [
  "dependencies",
  "optionalDependencies",
  "peerDependencies",
  "bundledDependencies",
  "bundleDependencies",
]) {
  assert.equal(Object.keys(protocolManifest[field] ?? {}).length, 0);
}
assert.deepEqual(
  Object.keys(protocolManifest.exports).sort(),
  [".", "./package.json"],
  "@ipab/app-protocol must expose only '.' and './package.json'",
);
const protocolEntryUrl = new URL(
  protocolManifest.exports["."].import,
  protocolManifestUrl,
);
const protocolRoot = await import(protocolEntryUrl.href);
const encodedStop = protocolRoot.encodeDownFrame({ kind: "stop" });
assert.deepEqual(protocolRoot.parseDownFrame(encodedStop), { kind: "stop" });
assert.throws(
  () =>
    protocolRoot.parseUpFrame(new TextEncoder().encode('{"kind":"stop"}\n')),
  (err) =>
    err instanceof protocolRoot.AppProtocolError && err.code === "INVALID_KIND",
);
for (const name of names) {
  const pkg = JSON.parse(
    await readFile(join("node_modules", name, "package.json"), "utf8"),
  );
  for (const subpath of Object.keys(pkg.exports)) {
    if (subpath === "./package.json") continue;
    await import(subpath === "." ? name : `${name}${subpath.slice(1)}`);
  }
  for (const entry of Object.values(pkg.bin ?? {})) {
    const result = spawnSync(
      process.execPath,
      [join("node_modules", name, entry), "--version"],
      { encoding: "utf8", shell: false, timeout: 30_000 },
    );
    if (result.error) throw result.error;
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), pkg.version);
    if (name === "@ipab/cli") {
      const cliSmokeDir = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-cli-smoke-"),
      );
      try {
        const bundleDir = join(cliSmokeDir, "sample");
        const carPath = join(cliSmokeDir, "sample.car");
        await mkdir(bundleDir, { recursive: true });
        await writeFile(
          join(bundleDir, ".bundle.yaml"),
          'title: "Smoke"\ndescription: "Smoke bundle"\nentry: "README.md"\ntype: ".bundle-type.yaml"\n',
        );
        await writeFile(
          join(bundleDir, ".bundle-type.yaml"),
          'contentType: "text/markdown"\n',
        );
        await writeFile(join(bundleDir, "README.md"), "# Smoke\n");
        const buildRes = spawnSync(
          process.execPath,
          [
            join("node_modules", name, entry),
            "bundle",
            "build",
            bundleDir,
            "--output",
            carPath,
            "--json",
          ],
          { encoding: "utf8", shell: false, timeout: 30_000 },
        );
        if (buildRes.error) throw buildRes.error;
        assert.equal(buildRes.status, 0, buildRes.stderr);

        const inspectRes = spawnSync(
          process.execPath,
          [
            join("node_modules", name, entry),
            "bundle",
            "inspect",
            carPath,
            "--json",
          ],
          { encoding: "utf8", shell: false, timeout: 30_000 },
        );
        if (inspectRes.error) throw inspectRes.error;
        assert.equal(inspectRes.status, 0, inspectRes.stderr);
        const inspected = JSON.parse(inspectRes.stdout);
        assert.equal(inspected.kind, "content-bundle");
        assert.equal(inspected.sourceKind, "car");
        assert.equal(inspected.manifest?.entry, "README.md");
        assert.equal(inspected.validation?.entry?.status, "schema-absent");

        const runInstalled = (...args) => {
          const result = spawnSync(
            process.execPath,
            [join(cliPackageDir, entry), ...args],
            {
              cwd: cliSmokeDir,
              encoding: "utf8",
              shell: false,
              timeout: 30_000,
            },
          );
          if (result.error) throw result.error;
          assert.equal(result.status, 0, result.stderr);
          assert.equal(result.stderr, "");
          return result.stdout;
        };
        const runDiff = (...args) => runInstalled("bundle", "diff", ...args);
        assert.match(runDiff("--help"), /local Bundle root CID/);
        await writeFile(join(bundleDir, "README.md"), "# After\n");
        const targetCar = join(cliSmokeDir, "after.car");
        runInstalled(
          "bundle",
          "build",
          bundleDir,
          "--output",
          targetCar,
          "--json",
        );
        await writeFile(join(bundleDir, "README.md"), "# Smoke\n");
        const coldState = join(cliSmokeDir, "diff-state");
        const mixed = JSON.parse(
          runDiff(
            "--state-dir",
            coldState,
            "./sample",
            "./after.car",
            "--json",
          ),
        );
        assert.equal(mixed.version, 1);
        assert.equal(mixed.baseCid, inspected.cid);
        assert.match(mixed.modified[0].patch, /-# Smoke\n\+# After\n/);
        await assert.rejects(access(coldState), { code: "ENOENT" });

        const { L1Host } = await import(
          (await resolveFrom(cliPackageDir, "@ipab/host")).href
        );
        const diffHost = new L1Host({
          stateDir: coldState,
          verifyDirectory: false,
          maintenanceIntervalMs: 0,
        });
        try {
          await diffHost.start();
          const save = async (path, file) => {
            const { stdout } = await exec(
              process.execPath,
              [
                join(cliPackageDir, entry),
                "--state-dir",
                coldState,
                "fs",
                "set",
                path,
                file,
                "--json",
              ],
              {
                cwd: cliSmokeDir,
                encoding: "utf8",
                windowsHide: true,
                timeout: 30_000,
              },
            );
            return JSON.parse(stdout);
          };
          const before = await save("/before", carPath);
          const after = await save("/after", targetCar);
          assert.equal(before.cid, mixed.baseCid);
          assert.equal(after.cid, mixed.targetCid);
        } finally {
          await diffHost.stop();
        }
        assert.deepEqual(
          JSON.parse(
            runDiff(
              "--state-dir",
              coldState,
              mixed.baseCid,
              mixed.targetCid,
              "--json",
            ),
          ),
          mixed,
        );
        assert.match(
          runDiff("--state-dir", coldState, mixed.baseCid, mixed.targetCid),
          /-# Smoke\n\+# After\n/,
        );

        const carIteratorUrl = await resolveInstalledExport(
          cliPackageDir,
          installedNodeModules,
          "@ipld/car/iterator",
        );
        const { CarBlockIterator } = await import(carIteratorUrl.href);
        const bundleUrl = await resolveInstalledExport(
          cliPackageDir,
          installedNodeModules,
          "@ipab/bundle",
        );
        const { openBundle } = await import(bundleUrl.href);
        const carIterator = await CarBlockIterator.fromBytes(
          await readFile(carPath),
        );
        const roots = await carIterator.getRoots();
        assert.equal(
          roots.length,
          1,
          "sample.car must contain exactly one root CID",
        );
        const rootCid = roots[0].toV1();
        assert.equal(
          rootCid.toString(),
          inspected.cid,
          "sample.car root CID must match inspected CID",
        );
        const maxBlockBytes = 2 * 1024 * 1024;
        const maxBlocks = 1024;
        const blockMap = new Map();
        let blockCount = 0;
        for await (const block of carIterator) {
          blockCount += 1;
          assert.ok(
            blockCount <= maxBlocks,
            `sample.car exceeds max block count (${maxBlocks})`,
          );
          assert.ok(
            block.bytes.byteLength <= maxBlockBytes,
            `Block ${block.cid.toString()} exceeds maxBlockBytes (${maxBlockBytes})`,
          );
          blockMap.set(
            block.cid.toV1().toString(),
            Uint8Array.from(block.bytes),
          );
        }
        assert.ok(
          blockMap.has(rootCid.toString()),
          "sample.car must contain the inspected root CID",
        );
        const opened = await openBundle(rootCid, {
          resolveCid: async (cid) => {
            const bytes = blockMap.get(cid.toV1().toString());
            if (!bytes) throw new Error(`Missing block ${cid.toString()}`);
            return bytes;
          },
        });
        assert.equal(opened.cid.toV1().toString(), inspected.cid);
        assert.equal(opened.manifest.title, "Smoke");
        assert.equal(opened.manifest.entry, "README.md");
        assert.equal(opened.validation.status, "schema-absent");
        assert.deepEqual(opened.files, [
          ".bundle-type.yaml",
          ".bundle.yaml",
          "README.md",
        ]);
        const entryText = await new Response(
          await opened.readFile("README.md"),
        ).text();
        assert.equal(entryText, "# Smoke\n");

        const serviceSpecRes = spawnSync(
          process.execPath,
          [
            join("node_modules", name, entry),
            "host",
            "service-spec",
            "--platform",
            "linux",
            "--state-dir",
            "/tmp/ipab-smoke-state",
            "--json",
          ],
          { encoding: "utf8", shell: false, timeout: 30_000 },
        );
        if (serviceSpecRes.error) throw serviceSpecRes.error;
        assert.equal(serviceSpecRes.status, 0, serviceSpecRes.stderr);
        const serviceSpec = JSON.parse(serviceSpecRes.stdout);
        assert.equal(serviceSpec.platform, "linux");
        assert.equal(serviceSpec.manager, "systemd-user");
        assert.equal(serviceSpec.schemaVersion, 2);
        assert.equal(serviceSpec.managesIndividualApps, false);

        // GW-29: Packaged CLI gateway/remote command surface & zero local fallback
        const isolatedEnv = {
          ...Object.fromEntries(
            Object.entries(process.env).filter(([name]) =>
              /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|COMSPEC|TEMP|TMP|TMPDIR|LANG|LC_ALL)$/i.test(
                name,
              ),
            ),
          ),
          IPAB_GATEWAY_CONFIG_DIR: join(cliSmokeDir, "gw-cfg"),
          IPAB_GATEWAY_CREDENTIALS_DIR: join(cliSmokeDir, "creds-unused"),
          XDG_CONFIG_HOME: join(cliSmokeDir, "gw-cfg"),
          APPDATA: join(cliSmokeDir, "gw-cfg"),
          HOME: join(cliSmokeDir, "gw-cfg"),
          USERPROFILE: join(cliSmokeDir, "gw-cfg"),
        };
        const cliBin = join("node_modules", name, entry);
        const traceFile = join(cliSmokeDir, "load-trace.mjs");
        await writeFile(traceFile, traceHook);
        const tracePreload = pathToFileURL(traceFile).href;
        const traceEnv = (log, env) => ({
          ...env,
          IPAB_SMOKE_LOAD_TRACE: log,
        });
        const runTraced = async (
          args,
          { env = isolatedEnv, surface, input } = {},
        ) => {
          const log = join(cliSmokeDir, `${randomUUID()}.jsonl`);
          const result = spawnSync(
            process.execPath,
            ["--import", tracePreload, cliBin, ...args],
            {
              encoding: "utf8",
              shell: false,
              timeout: 30_000,
              env: traceEnv(log, env),
              input,
            },
          );
          if (result.error) throw result.error;
          await assertLoadTrace(log, { cli: true, surface });
          return result;
        };
        const serviceEnv = {
          ...isolatedEnv,
          LOCALAPPDATA: join(cliSmokeDir, "local-app-data"),
          XDG_STATE_HOME: join(cliSmokeDir, "user-state"),
        };
        const serviceStatus = await runTraced(
          [
            "host",
            "service-status",
            "--state-dir",
            join(cliSmokeDir, "uninitialized-workbench"),
            "--json",
          ],
          { env: serviceEnv, surface: "managed" },
        );
        if (serviceStatus.error) throw serviceStatus.error;
        assert.equal(serviceStatus.status, 0, serviceStatus.stderr);
        assert.equal(JSON.parse(serviceStatus.stdout).registration, "absent");

        const gwHelp = await runTraced(["gateway", "--help"]);
        if (gwHelp.error) throw gwHelp.error;
        assert.equal(gwHelp.status, 0, gwHelp.stderr);
        assert.match(gwHelp.stdout, /\bstatus\b/);

        const remoteHelp = await runTraced(["remote", "--help"]);
        if (remoteHelp.error) throw remoteHelp.error;
        assert.equal(remoteHelp.status, 0, remoteHelp.stderr);
        assert.match(remoteHelp.stdout, /\btest\b/);
        assert.doesNotMatch(remoteHelp.stdout, /\bprobe\b/);

        const remoteListRes = spawnSync(
          process.execPath,
          [cliBin, "remote", "list", "--json"],
          { encoding: "utf8", shell: false, timeout: 30_000, env: isolatedEnv },
        );
        if (remoteListRes.error) throw remoteListRes.error;
        assert.equal(remoteListRes.status, 0, remoteListRes.stderr);
        const remoteListJson = JSON.parse(remoteListRes.stdout);
        assert.deepEqual(remoteListJson.remotes, []);

        const syntax = await runTraced(["remote", "test"]);
        assert.equal(syntax.status, 2);
        assert.match(syntax.stderr, /Invalid argument count for "remote test"/);

        // GW-30: Packaged stdio MCP surface & remote fail-closed check
        const mcpInitMsg =
          JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2024-11-05",
              capabilities: {},
              clientInfo: { name: "package-smoke", version: "1.0.0" },
            },
          }) +
          "\n" +
          JSON.stringify({
            jsonrpc: "2.0",
            method: "notifications/initialized",
          }) +
          "\n" +
          JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/list",
            params: {},
          }) +
          "\n";

        // Only Host ships the Gateway closure; neither package installs Gateway.
        for (const field of [
          "dependencies",
          "optionalDependencies",
          "peerDependencies",
        ]) {
          assert.equal(
            hostManifest[field]?.["@ipab/gateway"],
            undefined,
            `@ipab/host must not declare @ipab/gateway in ${field}`,
          );
          assert.equal(
            cliManifest[field]?.["@ipab/gateway"],
            undefined,
            `@ipab/cli must not declare @ipab/gateway in ${field}`,
          );
        }
        assert.equal(cliManifest.devDependencies?.["@ipab/gateway"], undefined);
        assert.equal(cliManifest.imports?.["#gateway-client"], undefined);
        assert.equal(cliManifest.imports?.["#gateway-identity"], undefined);
        for (const dir of [cliPackageDir, hostPackageDir]) {
          await exec(
            process.execPath,
            [
              "--no-global-search-paths",
              "--input-type=module",
              "--eval",
              `import assert from "node:assert/strict";
             try {
               assert.fail("Private Gateway resolved: " + import.meta.resolve("@ipab/gateway/package.json"));
             } catch (error) {
               if (error.code !== "ERR_MODULE_NOT_FOUND") throw error;
             }`,
            ],
            { cwd: dir, env: isolatedEnv, timeout: 30_000 },
          );
        }
        await assert.rejects(
          () => access(join("node_modules", "@ipab", "gateway")),
          "Private @ipab/gateway must not exist in isolated consumer node_modules",
        );
        for (const file of [
          "index.js",
          "server.js",
          "client.js",
          "identity.js",
        ]) {
          await access(
            join(hostPackageDir, "dist", "internal", "gateway", file),
          );
        }
        await assert.rejects(
          () => access(join(cliPackageDir, "dist", "internal", "gateway")),
          { code: "ENOENT" },
        );
        await assertGatewayMaps();
        for (const [surface, keys] of [
          [
            "client",
            [
              "addRemote",
              "createRemoteWorkbenchConnector",
              "getRemote",
              "listRemotes",
              "probeRemoteHost",
              "removeRemote",
            ],
          ],
          [
            "identity",
            [
              "importGatewayIdentity",
              "initGatewayIdentity",
              "rotateGatewayIdentity",
              "sanitizeEd25519PublicJwk",
              "showGatewayIdentity",
              "validateLocalVerifiedProjection",
            ],
          ],
        ]) {
          const log = join(cliSmokeDir, `entry-${surface}.jsonl`);
          const { stdout } = await exec(
            process.execPath,
            [
              "--import",
              tracePreload,
              "--input-type=module",
              "--eval",
              "console.log(JSON.stringify(Object.keys(await import(process.argv[1])).sort()))",
              `@ipab/host/gateway-${surface}`,
            ],
            {
              cwd: cliPackageDir,
              env: traceEnv(log, isolatedEnv),
              timeout: 30_000,
            },
          );
          assert.deepEqual(JSON.parse(stdout), keys);
          await assertLoadTrace(log, { surface, pure: true });
        }
        await exec(
          process.execPath,
          [
            "--input-type=module",
            "--eval",
            `import assert from "node:assert/strict";
           await assert.rejects(import("@ipab/host/dist/internal/gateway/server.js"),
             { code: "ERR_PACKAGE_PATH_NOT_EXPORTED" });`,
          ],
          { cwd: cliPackageDir, env: isolatedEnv, timeout: 30_000 },
        );

        // GW-29 + GW-30: Real mTLS packaged CLI & stdio MCP round-trip against installed @ipab/host + real L0 kernel
        const derLen = (len) => {
          if (len < 0x80) return Buffer.from([len]);
          const out = [];
          let n = len;
          while (n > 0) {
            out.unshift(n & 0xff);
            n >>= 8;
          }
          return Buffer.from([0x80 | out.length, ...out]);
        };
        const derTag = (tag, content) =>
          Buffer.concat([Buffer.from([tag]), derLen(content.length), content]);
        const derSeq = (...items) => derTag(0x30, Buffer.concat(items));
        const derSet = (...items) => derTag(0x31, Buffer.concat(items));
        const derInt = (val) => {
          let buf = Buffer.isBuffer(val)
            ? val
            : Buffer.from(
                BigInt(val).toString(16).padStart(2, "0").length % 2 === 0
                  ? BigInt(val).toString(16).padStart(2, "0")
                  : `0${BigInt(val).toString(16)}`,
                "hex",
              );
          if (buf.length === 0 || (buf[0] & 0x80) !== 0) {
            buf = Buffer.concat([Buffer.from([0x00]), buf]);
          }
          return derTag(0x02, buf);
        };
        const derBitStr = (bytes) =>
          derTag(0x03, Buffer.concat([Buffer.from([0]), bytes]));
        const derOid = (oid) => {
          const p = oid.split(".").map(Number);
          const out = [p[0] * 40 + p[1]];
          for (let i = 2; i < p.length; i++) {
            let v = p[i];
            if (v === 0) {
              out.push(0);
              continue;
            }
            const enc = [];
            while (v > 0) {
              enc.unshift(v & 0x7f);
              v >>= 7;
            }
            for (let j = 0; j < enc.length - 1; j++) enc[j] |= 0x80;
            out.push(...enc);
          }
          return derTag(0x06, Buffer.from(out));
        };
        const derTime = (d) => {
          const yy = String(d.getUTCFullYear() % 100).padStart(2, "0");
          const mm = String(d.getUTCMonth() + 1).padStart(2, "0");
          const dd = String(d.getUTCDate()).padStart(2, "0");
          const hh = String(d.getUTCHours()).padStart(2, "0");
          const mi = String(d.getUTCMinutes()).padStart(2, "0");
          const ss = String(d.getUTCSeconds()).padStart(2, "0");
          return derTag(
            0x17,
            Buffer.from(`${yy}${mm}${dd}${hh}${mi}${ss}Z`, "ascii"),
          );
        };
        const derExt = (oid, critical, val) =>
          derSeq(
            derOid(oid),
            ...(critical ? [derTag(0x01, Buffer.from([0xff]))] : []),
            derTag(0x04, val),
          );
        const makeP256Leaf = (deviceId) => {
          const sanDns = `d-${createHash("sha256").update(deviceId, "utf8").digest("hex")}.ipab.invalid`;
          const { publicKey, privateKey } = generateKeyPairSync("ec", {
            namedCurve: "prime256v1",
          });
          const sigAlg = derSeq(derOid("1.2.840.10045.4.3.2"));
          const serial = createHash("sha256")
            .update(`${deviceId}:${Date.now()}:${Math.random()}`)
            .digest()
            .subarray(0, 16);
          serial[0] = serial[0] & 0x7f || 1;
          const subject = derSeq(
            derSet(
              derSeq(derOid("2.5.4.3"), derTag(0x0c, Buffer.from(sanDns))),
            ),
          );
          const now = Date.now();
          const tbs = derSeq(
            derTag(0xa0, derInt(2)),
            derInt(serial),
            sigAlg,
            subject,
            derSeq(
              derTime(new Date(now - 60_000)),
              derTime(new Date(now + 7 * 86_400_000)),
            ),
            subject,
            publicKey.export({ type: "spki", format: "der" }),
            derTag(
              0xa3,
              derSeq(
                derExt("2.5.29.19", true, derSeq()),
                derExt("2.5.29.15", true, derBitStr(Buffer.from([0x80]))),
                derExt(
                  "2.5.29.37",
                  false,
                  derSeq(
                    derOid("1.3.6.1.5.5.7.3.1"),
                    derOid("1.3.6.1.5.5.7.3.2"),
                  ),
                ),
                derExt(
                  "2.5.29.17",
                  false,
                  derSeq(derTag(0x82, Buffer.from(sanDns, "ascii"))),
                ),
              ),
            ),
          );
          const sig = cryptoSign("sha256", tbs, privateKey);
          const certDer = derSeq(tbs, sigAlg, derBitStr(sig));
          const keyPem = privateKey
            .export({ type: "pkcs8", format: "pem" })
            .toString();
          return { deviceId, certDer, keyPem };
        };
        const makeEd25519 = () => {
          const { publicKey, privateKey } = generateKeyPairSync("ed25519");
          const jwk = publicKey.export({ format: "jwk" });
          const publicJwk = { kty: "OKP", crv: "Ed25519", x: jwk.x };
          const keyId = createHash("sha256")
            .update(JSON.stringify({ crv: "Ed25519", kty: "OKP", x: jwk.x }))
            .digest("base64url");
          return { publicKey, privateKey, publicJwk, keyId };
        };

        const gwStateDir = join(cliSmokeDir, "gw-host-state");
        const gwCredsDir = join(cliSmokeDir, "gw-creds");
        const gwRemotesPath = join(cliSmokeDir, "gw-remotes.json");
        const gwEnv = {
          ...isolatedEnv,
          IPAB_GATEWAY_CREDENTIALS_DIR: gwCredsDir,
          IPAB_REMOTES_PATH: gwRemotesPath,
        };
        const remoteEnv = {
          ...gwEnv,
          IPAB_STATE_DIR: join(cliSmokeDir, "local-sentinel-state"),
          IPAB_GATEWAY_CREDENTIALS_DIR: join(cliSmokeDir, "client-creds"),
        };
        const rootEd = makeEd25519();
        const dirEd = makeEd25519();
        const hostHot = makeEd25519();
        const clientHot = makeEd25519();
        const clientDeviceId = randomUUID();
        const rootJwkPath = join(cliSmokeDir, "trust-root.jwk.json");
        await writeFile(rootJwkPath, JSON.stringify(rootEd.publicJwk), "utf8");
        await chmod(rootJwkPath, 0o400);

        const localCtx = {
          source: "local",
          signal: new AbortController().signal,
        };
        let hostDeviceId = "";
        let installedRosterJws = "";
        const bootHost = new L1Host({
          stateDir: gwStateDir,
          trustRoot: rootJwkPath,
          initTrust: true,
          verifyDirectory: false,
          maintenanceIntervalMs: 0,
          env: gwEnv,
        });
        const listen = net.Server.prototype.listen;
        const observedListeners = [];
        net.Server.prototype.listen = function (...args) {
          observedListeners.push(this);
          return Reflect.apply(listen, this, args);
        };
        try {
          const s = await bootHost.start().finally(() => {
            net.Server.prototype.listen = listen;
          });
          hostDeviceId = s.deviceId;
          assert.equal(s.gateway.state, "disabled");
          assert.equal(s.gateway.listening, false);
          assert.equal(s.gateway.endpoint, undefined);
          const addresses = observedListeners.map((server) => server.address());
          const { L1IpcClient } = await import("@ipab/host-client");
          const endpointStatus = await new L1IpcClient({
            stateDir: gwStateDir,
          }).hostStatus();
          assert.equal(
            endpointStatus.workbenchRunId,
            s.workbenchRunId,
            "IPC health response did not come from the started Host",
          );
          assert.ok(
            addresses.every((address) => typeof address === "string"),
            "Default Host unexpectedly created a TCP listener",
          );
          console.log(
            "Default Host listener probe: IPC observed; zero TCP listeners",
          );
          const members = [
            { deviceId: hostDeviceId, key: hostHot.publicJwk },
            { deviceId: clientDeviceId, key: clientHot.publicJwk },
          ].sort((a, b) => (a.deviceId < b.deviceId ? -1 : 1));
          const hdrB64 = Buffer.from(
            JSON.stringify({
              alg: "EdDSA",
              kid: rootEd.keyId,
              typ: "ipab-roster-v1+jws",
            }),
          ).toString("base64url");
          const payB64 = Buffer.from(
            JSON.stringify({
              root: rootEd.keyId,
              generation: "1",
              epoch: "1",
              members,
            }),
          ).toString("base64url");
          const sigB64 = cryptoSign(
            null,
            Buffer.from(`${hdrB64}.${payB64}`, "ascii"),
            rootEd.privateKey,
          ).toString("base64url");
          const api = bootHost.getHostApi();
          installedRosterJws = `${hdrB64}.${payB64}.${sigB64}`;
          await api.trust.install({ roster: installedRosterJws }, localCtx);
          const putReceipt = await api.content.putFile(
            [Buffer.from("hello-from-packaged-gateway\n", "utf8")],
            localCtx,
          );
          const snap = await api.content.snapshot(localCtx);
          await api.content.commit(
            {
              expectedHead: snap.headCid,
              changes: [
                {
                  kind: "bind",
                  path: "/smoke.txt",
                  cid: putReceipt.cid,
                  expect: { kind: "absent" },
                },
              ],
            },
            localCtx,
          );
        } finally {
          await bootHost.stop();
        }

        const hostLeaf = makeP256Leaf(hostDeviceId);
        const clientLeaf = makeP256Leaf(clientDeviceId);
        const dirPayloadB64 = Buffer.from(
          JSON.stringify({
            v: 1,
            root: rootEd.keyId,
            serial: "1",
            minGeneration: "0",
            expiresAt: new Date(Date.now() + 7 * 86_400_000)
              .toISOString()
              .replace(/\.\d{3}Z$/, "Z"),
            members: [
              {
                deviceId: hostLeaf.deviceId,
                memberX: hostHot.publicJwk.x,
                certDer: hostLeaf.certDer.toString("base64url"),
              },
              {
                deviceId: clientLeaf.deviceId,
                memberX: clientHot.publicJwk.x,
                certDer: clientLeaf.certDer.toString("base64url"),
              },
            ],
          }),
          "utf8",
        ).toString("base64url");
        const dirSigB64 = cryptoSign(
          null,
          Buffer.concat([
            Buffer.from("ipab.gateway.members.v1\n", "utf8"),
            Buffer.from(dirPayloadB64, "ascii"),
          ]),
          dirEd.privateKey,
        ).toString("base64url");
        const dirFile = join(cliSmokeDir, "directory.json");
        const dirKeyFile = join(cliSmokeDir, "dir-pub.pem");
        const dirKeyFp = createHash("sha256")
          .update(dirEd.publicKey.export({ type: "spki", format: "der" }))
          .digest("hex");
        await writeFile(
          dirFile,
          JSON.stringify({ payload: dirPayloadB64, signature: dirSigB64 }),
        );
        await writeFile(
          dirKeyFile,
          dirEd.publicKey.export({ type: "spki", format: "pem" }).toString(),
        );
        const hostCertFile = join(cliSmokeDir, "host-leaf.der");
        const hostKeyFile = join(cliSmokeDir, "host-key.pem");
        const clientCertFile = join(cliSmokeDir, "client-leaf.der");
        const clientKeyFile = join(cliSmokeDir, "client-key.pem");
        await writeFile(hostCertFile, hostLeaf.certDer);
        await writeFile(hostKeyFile, hostLeaf.keyPem);
        await writeFile(clientCertFile, clientLeaf.certDer);
        await writeFile(clientKeyFile, clientLeaf.keyPem);

        const projection = {
          root: rootEd.keyId,
          generation: "1",
          epoch: "1",
          rosterDigest: createHash("sha256")
            .update(installedRosterJws)
            .digest("hex"),
          members: {
            [hostDeviceId]: hostHot.publicJwk.x,
            [clientDeviceId]: clientHot.publicJwk.x,
          },
        };
        const writeProjection = async (name, value) => {
          const path = join(cliSmokeDir, `${name}.json`);
          await writeFile(path, JSON.stringify(value));
          return ["--local-projection", path];
        };
        for (const [alias, devId, certF, keyF, env, pins] of [
          [
            "host-a",
            hostDeviceId,
            hostCertFile,
            hostKeyFile,
            gwEnv,
            ["--root-key", rootJwkPath],
          ],
          [
            "client-b",
            clientDeviceId,
            clientCertFile,
            clientKeyFile,
            remoteEnv,
            [
              "--root-key",
              rootJwkPath,
              ...(await writeProjection("projection", projection)),
            ],
          ],
          [
            "unpinned",
            clientDeviceId,
            clientCertFile,
            clientKeyFile,
            remoteEnv,
            [],
          ],
          [
            "no-projection",
            clientDeviceId,
            clientCertFile,
            clientKeyFile,
            remoteEnv,
            ["--root-key", rootJwkPath],
          ],
          [
            "removed",
            clientDeviceId,
            clientCertFile,
            clientKeyFile,
            remoteEnv,
            [
              "--root-key",
              rootJwkPath,
              ...(await writeProjection("removed", {
                ...projection,
                members: { [clientDeviceId]: clientHot.publicJwk.x },
              })),
            ],
          ],
        ]) {
          const impRes = await runTraced(
            [
              "gateway",
              "identity",
              "import",
              alias,
              "--device-id",
              devId,
              "--cert",
              certF,
              "--key",
              keyF,
              "--directory",
              dirFile,
              "--directory-key",
              dirKeyFile,
              "--root",
              rootEd.keyId,
              ...pins,
              "--directory-key-fingerprint",
              dirKeyFp,
              "--json",
            ],
            { env, surface: "identity" },
          );
          if (impRes.error) throw impRes.error;
          assert.equal(impRes.status, 0, impRes.stderr);
          const summary = JSON.parse(impRes.stdout);
          assert.equal(summary.alias, alias);
          assert.equal(summary.deviceId, devId);
          assert.equal(summary.hasDirectory, true);
          assert.equal(
            summary.certSha256,
            createHash("sha256")
              .update(await readFile(certF))
              .digest("hex"),
          );
        }

        let openssl = "openssl";
        if (
          process.platform === "win32" &&
          spawnSync(openssl, ["version"], { env: isolatedEnv }).error?.code ===
            "ENOENT"
        ) {
          const { stdout } = await exec("git", ["--exec-path"], {
            env: isolatedEnv,
          });
          openssl = join(
            stdout.trim(),
            "..",
            "..",
            "..",
            "usr",
            "bin",
            "openssl.exe",
          );
        }
        const identitySummary = async (action, args) => {
          const result = await runTraced(
            ["gateway", "identity", action, "generated", ...args, "--json"],
            { env: remoteEnv, surface: "identity" },
          );
          assert.equal(result.status, 0, result.stderr || result.stdout);
          const summary = JSON.parse(result.stdout);
          assert.equal(summary.alias, "generated");
          assert.equal(summary.deviceId, clientDeviceId);
          return summary;
        };
        const generateArgs = [
          "--device-id",
          clientDeviceId,
          "--openssl",
          openssl,
        ];
        const generated = await identitySummary("init", generateArgs);
        const rotated = await identitySummary("rotate", generateArgs);
        assert.ok(generated.version);
        assert.match(generated.certSha256, /^[0-9a-f]{64}$/);
        assert.equal(rotated.sanDns, generated.sanDns);
        assert.notEqual(rotated.version, generated.version);
        assert.notEqual(rotated.certSha256, generated.certSha256);
        assert.deepEqual(await identitySummary("show", []), rotated);
        console.log(
          "Packaged identity init/import/show/rotate: summaries and isolated loads verified",
        );

        const gwPort = await new Promise((resolve, reject) => {
          const s = net.createServer();
          s.on("error", reject);
          s.listen(0, "127.0.0.1", () => {
            const addr = s.address();
            s.close((err) => (err ? reject(err) : resolve(addr.port)));
          });
        });
        await writeFile(
          join(gwStateDir, "config.json"),
          JSON.stringify({
            "gateway.enabled": true,
            "gateway.host": "127.0.0.1",
            "gateway.port": gwPort,
            "gateway.identityRef": "ref:host-a",
          }),
          "utf8",
        );

        const liveHost = new L1Host({
          stateDir: gwStateDir,
          trustRoot: rootJwkPath,
          verifyDirectory: false,
          maintenanceIntervalMs: 0,
          env: gwEnv,
        });
        const sentinel = new L1Host({
          stateDir: remoteEnv.IPAB_STATE_DIR,
          trustRoot: rootJwkPath,
          initTrust: true,
          verifyDirectory: false,
          maintenanceIntervalMs: 0,
          env: isolatedEnv,
        });
        try {
          const liveStatus = await liveHost.start();
          assert.equal(liveStatus.gateway.state, "listening");
          assert.equal(liveStatus.gateway.listening, true);
          const localStatusInfo = await sentinel.start();
          assert.notEqual(localStatusInfo.deviceId, hostDeviceId);
          const sentinelApi = sentinel.getHostApi();
          const sentinelContent = "local-sentinel-not-the-remote\n";
          const sentinelFile = await sentinelApi.content.putFile(
            [Buffer.from(sentinelContent)],
            localCtx,
          );
          const localStart = await sentinelApi.content.snapshot(localCtx);
          await sentinelApi.content.commit(
            {
              expectedHead: localStart.headCid,
              changes: [
                {
                  kind: "bind",
                  path: "/sentinel.txt",
                  cid: sentinelFile.cid,
                  expect: { kind: "absent" },
                },
              ],
            },
            localCtx,
          );
          const sentinelSnapshot = await sentinelApi.content.snapshot(localCtx);
          const failOptions = { env: remoteEnv, surface: "client" };
          const missing = await runTraced(
            ["--remote", "missing-alias", "host", "status", "--json"],
            failOptions,
          );
          assert.equal(missing.status, 1);
          assert.equal(JSON.parse(missing.stdout).error.code, "REMOTE_UNKNOWN");
          const missingMcp = await runTraced(
            ["--remote", "missing-alias", "mcp"],
            { ...failOptions, input: mcpInitMsg },
          );
          assert.equal(missingMcp.status, 1);
          assert.equal(missingMcp.stdout, "");
          assert.match(missingMcp.stderr, /Unknown remote workbench/);
          const localOnly = await runTraced(
            [
              "--remote",
              "missing-alias",
              "host",
              "service-spec",
              "--platform",
              "linux",
              "--json",
            ],
            { env: remoteEnv },
          );
          assert.equal(localOnly.status, 1);
          assert.equal(JSON.parse(localOnly.stdout).error.code, "LOCAL_ONLY");

          const manifestPath = join(hostPackageDir, "package.json");
          const oldHost = JSON.parse(await readFile(manifestPath, "utf8"));
          delete oldHost.exports["./gateway-client"];
          await rename(manifestPath, `${manifestPath}.original`);
          try {
            await writeFile(manifestPath, JSON.stringify(oldHost), {
              flag: "wx",
            });
            const missingEntry = await runTraced(
              ["--remote", "missing-alias", "host", "status", "--json"],
              { env: remoteEnv },
            );
            assert.equal(missingEntry.status, 1);
            const { error } = JSON.parse(missingEntry.stdout);
            assert.equal(error.code, "REMOTE_HOST_INSTALLATION");
            assert.match(error.message, /Reinstall a matching CLI and Host/);
          } finally {
            await rm(manifestPath, { force: true });
            await rename(`${manifestPath}.original`, manifestPath);
          }

          const runCliAsync = async (args, env, surface) => {
            const log = join(cliSmokeDir, `${randomUUID()}.jsonl`);
            const result = await new Promise((resolve, reject) => {
              const child = spawn(
                process.execPath,
                ["--import", tracePreload, cliBin, ...args],
                {
                  stdio: ["ignore", "pipe", "pipe"],
                  shell: false,
                  env: traceEnv(log, env),
                },
              );
              let stdout = "";
              let stderr = "";
              const timer = setTimeout(() => {
                child.kill();
                reject(
                  new Error(
                    `CLI timed out: ${args.join(" ")}\nstdout=${stdout}\nstderr=${stderr}`,
                  ),
                );
              }, 30_000);
              child.stdout.on("data", (d) => {
                stdout += d.toString("utf8");
              });
              child.stderr.on("data", (d) => {
                stderr += d.toString("utf8");
              });
              child.on("error", (err) => {
                clearTimeout(timer);
                reject(err);
              });
              child.on("close", (status) => {
                clearTimeout(timer);
                resolve({ status: status ?? 1, stdout, stderr });
              });
            });
            await assertLoadTrace(log, {
              cli: true,
              surface,
              localEndpoint: surface
                ? undefined
                : env.IPAB_STATE_DIR
                  ? localStatusInfo.endpoint
                  : liveStatus.endpoint,
              localIpc: !surface,
            });
            return result;
          };

          // 1. Local existing-only `ipab gateway status --json`
          const localGwStatus = await runCliAsync(
            ["--state-dir", gwStateDir, "gateway", "status", "--json"],
            gwEnv,
          );
          assert.equal(localGwStatus.status, 0, localGwStatus.stderr);
          assert.equal(JSON.parse(localGwStatus.stdout).state, "listening");
          const localStatus = await runCliAsync(
            ["--state-dir", gwStateDir, "host", "status", "--json"],
            gwEnv,
          );
          assert.equal(localStatus.status, 0, localStatus.stderr);
          assert.equal(JSON.parse(localStatus.stdout).deviceId, hostDeviceId);
          const localRead = await runCliAsync(
            ["--state-dir", gwStateDir, "fs", "cat", "/smoke.txt"],
            gwEnv,
          );
          assert.equal(localRead.status, 0, localRead.stderr);
          assert.equal(localRead.stdout, "hello-from-packaged-gateway\n");
          const sentinelRead = await runCliAsync(
            ["fs", "cat", "/sentinel.txt"],
            remoteEnv,
          );
          assert.equal(sentinelRead.status, 0, sentinelRead.stderr);
          assert.equal(sentinelRead.stdout, sentinelContent);
          const shown = await runCliAsync(
            ["gateway", "identity", "show", "client-b", "--json"],
            remoteEnv,
            "identity",
          );
          assert.equal(shown.status, 0, shown.stderr);
          assert.equal(JSON.parse(shown.stdout).deviceId, clientDeviceId);

          // 2. Register remote alias via `ipab remote add` & verify `ipab remote test`
          const addRes = await runCliAsync(
            [
              "remote",
              "add",
              "desk",
              `https://127.0.0.1:${String(gwPort)}`,
              "--device-id",
              hostDeviceId,
              "--identity-ref",
              "client-b",
              "--json",
            ],
            remoteEnv,
            "client",
          );
          assert.equal(addRes.status, 0, addRes.stderr);

          const testRes = await runCliAsync(
            ["remote", "test", "desk", "--json"],
            remoteEnv,
            "client",
          );
          assert.equal(testRes.status, 0, testRes.stderr);
          const testJson = JSON.parse(testRes.stdout);
          assert.equal(testJson.targetDeviceId, hostDeviceId);
          assert.equal(testJson.status.deviceId, hostDeviceId);

          // 3. Real mTLS remote CLI commands: host status, fs ls, fs cat
          const rStatus = await runCliAsync(
            ["--remote", "desk", "host", "status", "--json"],
            remoteEnv,
            "client",
          );
          assert.equal(rStatus.status, 0, rStatus.stderr);
          assert.equal(JSON.parse(rStatus.stdout).deviceId, hostDeviceId);

          const rLs = await runCliAsync(
            ["--remote", "desk", "fs", "ls", "/", "--json"],
            remoteEnv,
            "client",
          );
          assert.equal(rLs.status, 0, rLs.stderr);
          const lsJson = JSON.parse(rLs.stdout);
          assert.ok(
            lsJson.entries.some((e) => e.name === "smoke.txt"),
            "Remote fs ls / must return smoke.txt",
          );

          const rCat = await runCliAsync(
            ["--remote", "desk", "fs", "cat", "/smoke.txt"],
            remoteEnv,
            "client",
          );
          assert.equal(rCat.status, 0, rCat.stderr);
          assert.equal(rCat.stdout, "hello-from-packaged-gateway\n");

          // 4. Real mTLS packaged stdio MCP: initialize -> tools/list -> tools/call (host_status)
          const runMcp = async (target, env, surface, tool = "host_status") => {
            const log = join(cliSmokeDir, `${randomUUID()}.jsonl`);
            const result = await new Promise((resolve, reject) => {
              const child = spawn(
                process.execPath,
                ["--import", tracePreload, cliBin, ...target, "mcp"],
                {
                  stdio: ["pipe", "pipe", "pipe"],
                  shell: false,
                  env: traceEnv(log, env),
                },
              );
              let stdoutBuf = "";
              let stderrBuf = "";
              const responses = new Map();
              const timer = setTimeout(() => {
                child.kill();
                reject(
                  new Error(
                    `Packaged remote MCP timed out. stdout=${stdoutBuf} stderr=${stderrBuf}`,
                  ),
                );
              }, 20_000);
              child.stderr.on("data", (d) => {
                stderrBuf += d.toString("utf8");
              });
              child.stdout.on("data", (d) => {
                stdoutBuf += d.toString("utf8");
                let nl;
                while ((nl = stdoutBuf.indexOf("\n")) !== -1) {
                  const line = stdoutBuf.slice(0, nl).trim();
                  stdoutBuf = stdoutBuf.slice(nl + 1);
                  if (!line) continue;
                  const msg = JSON.parse(line);
                  if (msg.id !== undefined) {
                    responses.set(msg.id, msg);
                  }
                  if (
                    responses.has(1) &&
                    responses.has(2) &&
                    responses.has(3)
                  ) {
                    child.stdin.end();
                    break;
                  }
                }
              });
              child.on("error", (err) => {
                clearTimeout(timer);
                reject(err);
              });
              child.on("close", (status) => {
                clearTimeout(timer);
                if (status === 0 && responses.size === 3) resolve(responses);
                else
                  reject(
                    new Error(
                      `Packaged MCP closed with ${status}: ${stderrBuf}`,
                    ),
                  );
              });
              child.stdin.write(
                JSON.stringify({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "initialize",
                  params: {
                    protocolVersion: "2024-11-05",
                    capabilities: {},
                    clientInfo: { name: "package-smoke", version: "1.0.0" },
                  },
                }) +
                  "\n" +
                  JSON.stringify({
                    jsonrpc: "2.0",
                    method: "notifications/initialized",
                  }) +
                  "\n" +
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: 2,
                    method: "tools/list",
                    params: {},
                  }) +
                  "\n" +
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: 3,
                    method: "tools/call",
                    params: { name: tool, arguments: {} },
                  }) +
                  "\n",
              );
            });
            await assertLoadTrace(log, {
              cli: true,
              surface,
              localEndpoint: liveStatus.endpoint,
              localIpc: !surface,
            });
            return result;
          };
          const mcpResult = await runMcp(
            ["--remote", "desk"],
            remoteEnv,
            "client",
          );
          assert.ok(mcpResult.get(1)?.result?.serverInfo?.name);
          assert.ok(
            mcpResult
              .get(2)
              ?.result?.tools?.some((t) => t.name === "host_status"),
          );
          const statusToolText =
            mcpResult.get(3)?.result?.content?.[0]?.text ?? "";
          assert.notEqual(mcpResult.get(3)?.result?.isError, true);
          assert.equal(JSON.parse(statusToolText).deviceId, hostDeviceId);
          const localMcp = await runMcp(["--state-dir", gwStateDir], gwEnv);
          assert.equal(
            JSON.parse(localMcp.get(3).result.content[0].text).deviceId,
            hostDeviceId,
          );

          // Keep the local IPC endpoint available while the selected remote is unreachable.
          const { addRemote } = await import(
            (await resolveFrom(cliPackageDir, "@ipab/host/gateway-client")).href
          );
          for (const [alias, failure] of [
            ["unpinned", /cold-root|REMOTE_ROOT/i],
            ["no-projection", /projection|REMOTE_PROJECTION/i],
            ["removed", /local.*(?:projection|member)|REMOTE_AUTH_FAILED/i],
          ]) {
            await addRemote(
              {
                alias,
                origin: testJson.origin,
                deviceId: hostDeviceId,
                identityRef: alias,
              },
              { env: remoteEnv },
            );
            for (const argv of [
              ["remote", "test", alias],
              ["--remote", alias, "host", "status"],
            ]) {
              const invalid = await runCliAsync(
                [...argv, "--json"],
                remoteEnv,
                "client",
              );
              assert.notEqual(invalid.status, 0);
              assert.match(`${invalid.stdout}\n${invalid.stderr}`, failure);
            }
          }
          const unreachable = net.createServer((socket) => socket.destroy());
          await new Promise((resolve, reject) => {
            unreachable.once("error", reject);
            unreachable.listen(0, "127.0.0.1", resolve);
          });
          try {
            const selectedRemote = ["--remote", "unreachable"];
            const negativeEnv = remoteEnv;
            await addRemote(
              {
                alias: "unreachable",
                origin: `https://127.0.0.1:${unreachable.address().port}`,
                deviceId: hostDeviceId,
                identityRef: "client-b",
              },
              { env: negativeEnv },
            );
            for (const command of [
              [...selectedRemote, "host", "status"],
              ["remote", "test", "unreachable"],
            ]) {
              const negative = await runCliAsync(
                [...command, "--json"],
                negativeEnv,
                "client",
              );
              assert.equal(negative.status, 1);
              assert.equal(
                JSON.parse(negative.stdout).error.code,
                "REMOTE_TRANSPORT_ERROR",
              );
            }
            const negativeMcp = await runMcp(
              selectedRemote,
              negativeEnv,
              "client",
            );
            assert.equal(negativeMcp.get(3)?.result?.isError, true);
            assert.equal(
              JSON.parse(negativeMcp.get(3).result.content[0].text).error.code,
              "REMOTE_TRANSPORT_ERROR",
            );
          } finally {
            await new Promise((resolve) => unreachable.close(resolve));
          }
          const api = liveHost.getHostApi();
          const status = api.host.status;
          api.host.status = async (...args) => ({
            ...(await status(...args)),
            deviceId: localStatusInfo.deviceId,
          });
          try {
            const wrong = await runCliAsync(
              ["remote", "test", "desk", "--json"],
              remoteEnv,
              "client",
            );
            assert.equal(wrong.status, 1);
            assert.equal(
              JSON.parse(wrong.stdout).error.code,
              "REMOTE_IDENTITY_MISMATCH",
            );
          } finally {
            api.host.status = status;
          }
          const { HostApiError } = await import(
            (await resolveFrom(hostPackageDir, "@ipab/host-client")).href
          );
          const list = api.services.list;
          let capabilityCalls = 0;
          api.services.list = async () => {
            capabilityCalls++;
            throw new HostApiError(
              "NOT_IMPLEMENTED",
              "Remote does not support service listing.",
              501,
            );
          };
          try {
            const unsupported = await runCliAsync(
              ["--remote", "desk", "service", "list", "--json"],
              remoteEnv,
              "client",
            );
            assert.equal(unsupported.status, 1);
            assert.match(
              unsupported.stdout,
              /Remote does not support service listing/,
            );
            const unsupportedMcp = await runMcp(
              ["--remote", "desk"],
              remoteEnv,
              "client",
              "service_list",
            );
            assert.equal(unsupportedMcp.get(3)?.result?.isError, true);
            assert.match(
              unsupportedMcp.get(3).result.content[0].text,
              /Remote does not support service listing/,
            );
            assert.equal(capabilityCalls, 2);
          } finally {
            api.services.list = list;
          }
          assert.deepEqual(
            await sentinelApi.content.snapshot(localCtx),
            sentinelSnapshot,
          );
          console.log(
            `Gateway smoke: remote ${hostDeviceId}, local sentinel ${localStatusInfo.deviceId}; distinct content, error semantics and zero fallback verified`,
          );
        } finally {
          await Promise.all([liveHost.stop(), sentinel.stop()]);
        }
      } finally {
        await rm(cliSmokeDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      }
    }
  }
}
