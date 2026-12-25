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
  rm,
  writeFile,
} from "node:fs/promises";
import net from "node:net";
import { join, sep } from "node:path";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";

const exec = promisify(execFile);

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

        const { L1Host } = await import("@ipab/host");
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

        const carIteratorUrl = await resolveCliEsmExport(
          cliPackageDir,
          installedNodeModules,
          "@ipld/car/iterator",
        );
        const { CarBlockIterator } = await import(carIteratorUrl.href);
        const bundleUrl = await resolveCliEsmExport(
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
          ...process.env,
          IPAB_GATEWAY_CONFIG_DIR: join(cliSmokeDir, "gw-cfg"),
          XDG_CONFIG_HOME: join(cliSmokeDir, "gw-cfg"),
          APPDATA: join(cliSmokeDir, "gw-cfg"),
          HOME: join(cliSmokeDir, "gw-cfg"),
          USERPROFILE: join(cliSmokeDir, "gw-cfg"),
        };
        const cliBin = join("node_modules", name, entry);
        const serviceEnv = {
          ...isolatedEnv,
          LOCALAPPDATA: join(cliSmokeDir, "local-app-data"),
          XDG_STATE_HOME: join(cliSmokeDir, "user-state"),
        };
        const serviceStatus = spawnSync(
          process.execPath,
          [
            cliBin,
            "host",
            "service-status",
            "--state-dir",
            join(cliSmokeDir, "uninitialized-workbench"),
            "--json",
          ],
          {
            env: serviceEnv,
            encoding: "utf8",
            windowsHide: true,
            timeout: 30_000,
          },
        );
        if (serviceStatus.error) throw serviceStatus.error;
        assert.equal(serviceStatus.status, 0, serviceStatus.stderr);
        assert.equal(JSON.parse(serviceStatus.stdout).registration, "absent");

        const gwHelp = spawnSync(
          process.execPath,
          [cliBin, "gateway", "--help"],
          { encoding: "utf8", shell: false, timeout: 30_000, env: isolatedEnv },
        );
        if (gwHelp.error) throw gwHelp.error;
        assert.equal(gwHelp.status, 0, gwHelp.stderr);
        assert.match(gwHelp.stdout, /\bstatus\b/);

        const remoteHelp = spawnSync(
          process.execPath,
          [cliBin, "remote", "--help"],
          { encoding: "utf8", shell: false, timeout: 30_000, env: isolatedEnv },
        );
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

        const unusedStateDir = join(cliSmokeDir, "never-spawned-state");
        const remoteFailRes = spawnSync(
          process.execPath,
          [
            cliBin,
            "--remote",
            "missing-alias",
            "--state-dir",
            unusedStateDir,
            "host",
            "status",
            "--json",
          ],
          { encoding: "utf8", shell: false, timeout: 30_000, env: isolatedEnv },
        );
        if (remoteFailRes.error) throw remoteFailRes.error;
        assert.notEqual(
          remoteFailRes.status,
          0,
          "Packaged CLI --remote must fail closed without local fallback",
        );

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

        const mcpFailRes = spawnSync(
          process.execPath,
          [
            cliBin,
            "--remote",
            "missing-alias",
            "--state-dir",
            unusedStateDir,
            "mcp",
          ],
          {
            input: mcpInitMsg,
            encoding: "utf8",
            shell: false,
            timeout: 30_000,
            env: isolatedEnv,
          },
        );
        if (mcpFailRes.error) throw mcpFailRes.error;
        assert.notEqual(
          mcpFailRes.status,
          0,
          "Packaged MCP --remote must fail closed without local fallback",
        );

        // GW-30: Verify private @ipab/gateway is NOT in isolated node_modules or published manifests,
        // and embedded dist/internal/gateway closures match design (CLI does not bundle server.js).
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
        await assert.rejects(
          () => access(join("node_modules", "@ipab", "gateway")),
          "Private @ipab/gateway must not exist in isolated consumer node_modules",
        );
        await access(
          join(
            "node_modules",
            "@ipab",
            "host",
            "dist",
            "internal",
            "gateway",
            "index.js",
          ),
        );
        await access(
          join(cliPackageDir, "dist", "internal", "gateway", "client.js"),
        );
        await access(
          join(cliPackageDir, "dist", "internal", "gateway", "identity.js"),
        );
        await assert.rejects(
          () =>
            access(
              join(cliPackageDir, "dist", "internal", "gateway", "server.js"),
            ),
          "@ipab/cli embedded gateway closure must not include server.js",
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
        try {
          const s = await bootHost.start();
          hostDeviceId = s.deviceId;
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

        for (const [alias, devId, certF, keyF] of [
          ["host-a", hostDeviceId, hostCertFile, hostKeyFile],
          ["client-b", clientDeviceId, clientCertFile, clientKeyFile],
        ]) {
          const impRes = spawnSync(
            process.execPath,
            [
              cliBin,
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
              "--root-key",
              rootJwkPath,
              "--directory-key-fingerprint",
              dirKeyFp,
              "--json",
            ],
            { encoding: "utf8", shell: false, timeout: 30_000, env: gwEnv },
          );
          if (impRes.error) throw impRes.error;
          assert.equal(impRes.status, 0, impRes.stderr);
        }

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
        try {
          const liveStatus = await liveHost.start();
          assert.equal(liveStatus.gateway.state, "listening");
          assert.equal(liveStatus.gateway.listening, true);

          const runCliAsync = (args, env) =>
            new Promise((resolve, reject) => {
              const child = spawn(process.execPath, [cliBin, ...args], {
                stdio: ["ignore", "pipe", "pipe"],
                shell: false,
                env,
              });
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

          // 1. Local existing-only `ipab gateway status --json`
          const localGwStatus = await runCliAsync(
            ["--state-dir", gwStateDir, "gateway", "status", "--json"],
            gwEnv,
          );
          assert.equal(localGwStatus.status, 0, localGwStatus.stderr);
          assert.equal(JSON.parse(localGwStatus.stdout).state, "listening");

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
            gwEnv,
          );
          assert.equal(addRes.status, 0, addRes.stderr);

          const testRes = await runCliAsync(
            ["remote", "test", "desk", "--json"],
            gwEnv,
          );
          assert.equal(testRes.status, 0, testRes.stderr);
          const testJson = JSON.parse(testRes.stdout);
          assert.equal(testJson.targetDeviceId, hostDeviceId);
          assert.equal(testJson.status.deviceId, hostDeviceId);

          // 3. Real mTLS remote CLI commands: host status, fs ls, fs cat
          const rStatus = await runCliAsync(
            ["--remote", "desk", "host", "status", "--json"],
            gwEnv,
          );
          assert.equal(rStatus.status, 0, rStatus.stderr);
          assert.equal(JSON.parse(rStatus.stdout).deviceId, hostDeviceId);

          const rLs = await runCliAsync(
            ["--remote", "desk", "fs", "ls", "/", "--json"],
            gwEnv,
          );
          assert.equal(rLs.status, 0, rLs.stderr);
          const lsJson = JSON.parse(rLs.stdout);
          assert.ok(
            lsJson.entries.some((e) => e.name === "smoke.txt"),
            "Remote fs ls / must return smoke.txt",
          );

          const rCat = await runCliAsync(
            ["--remote", "desk", "fs", "cat", "/smoke.txt"],
            gwEnv,
          );
          assert.equal(rCat.status, 0, rCat.stderr);
          assert.equal(rCat.stdout, "hello-from-packaged-gateway\n");

          // 4. Real mTLS packaged stdio MCP: initialize -> tools/list -> tools/call (host_status)
          const mcpResult = await new Promise((resolve, reject) => {
            const child = spawn(
              process.execPath,
              [cliBin, "--remote", "desk", "mcp"],
              {
                stdio: ["pipe", "pipe", "pipe"],
                shell: false,
                env: gwEnv,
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
                if (responses.has(1) && responses.has(2) && responses.has(3)) {
                  clearTimeout(timer);
                  child.stdin.end();
                  child.kill();
                  resolve(responses);
                }
              }
            });
            child.on("error", (err) => {
              clearTimeout(timer);
              reject(err);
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
                  params: { name: "host_status", arguments: {} },
                }) +
                "\n",
            );
          });
          assert.ok(mcpResult.get(1)?.result?.serverInfo?.name);
          assert.ok(
            mcpResult
              .get(2)
              ?.result?.tools?.some((t) => t.name === "host_status"),
          );
          const statusToolText =
            mcpResult.get(3)?.result?.content?.[0]?.text ?? "";
          assert.ok(
            statusToolText.includes(hostDeviceId),
            `Remote MCP host_status tool must return target deviceId ${hostDeviceId}`,
          );

          // 5. GW-30: Verify embedded Gateway source maps resolve to existing packaged sources.
          for (const pkgName of ["host", "cli"]) {
            const gwDistDir = join(
              process.cwd(),
              "node_modules",
              "@ipab",
              pkgName,
              "dist",
              "internal",
              "gateway",
            );
            const mapEntries = (await readdir(gwDistDir)).filter((f) =>
              f.endsWith(".map"),
            );
            assert.ok(
              mapEntries.length > 0,
              `Expected embedded gateway source maps in @ipab/${pkgName}`,
            );
            for (const mapFile of mapEntries) {
              const mapPath = join(gwDistDir, mapFile);
              const parsed = JSON.parse(await readFile(mapPath, "utf8"));
              assert.ok(
                Array.isArray(parsed.sources) && parsed.sources.length > 0,
                `Empty sources array in ${mapPath}`,
              );
              for (const srcRel of parsed.sources) {
                await access(join(gwDistDir, srcRel));
              }
              if (mapFile.endsWith(".js.map")) {
                assert.ok(
                  Array.isArray(parsed.sourcesContent) &&
                    parsed.sourcesContent.length === parsed.sources.length,
                  `Missing sourcesContent in ${mapPath}`,
                );
              }
            }
          }
        } finally {
          await liveHost.stop();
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
