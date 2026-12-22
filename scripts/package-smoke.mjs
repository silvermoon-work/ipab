import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  realpath,
  rm,
  writeFile,
} from "node:fs/promises";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";

async function resolveCliEsmExport(
  cliPackageDir,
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
      cwd: cliPackageDir,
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
  "@ipab/app-protocol",
  "@ipab/bundle",
  "@ipab/bundle-builder",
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
  await readFile(
    join("node_modules", "@ipab/host-client", "package.json"),
    "utf8",
  ),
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
const hostManifest = JSON.parse(
  await readFile(join("node_modules", "@ipab/host", "package.json"), "utf8"),
);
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
const protocolRoot = await import("@ipab/app-protocol");
const encodedStop = protocolRoot.encodeDownFrame({ kind: "stop" });
assert.deepEqual(protocolRoot.parseDownFrame(encodedStop), { kind: "stop" });
assert.throws(
  () =>
    protocolRoot.parseUpFrame(new TextEncoder().encode('{"kind":"stop"}\n')),
  (err) =>
    err instanceof protocolRoot.AppProtocolError && err.code === "INVALID_KIND",
);
await import(
  new URL(protocolManifest.exports["."].import, protocolManifestUrl)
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

        const carIteratorUrl = await resolveCliEsmExport(
          cliPackageDir,
          installedNodeModules,
          "@ipld/car/iterator",
        );
        const { CarBlockIterator } = await import(carIteratorUrl.href);
        const { openBundle } = await import("@ipab/bundle");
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
        assert.equal(serviceSpec.managesIndividualApps, false);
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
