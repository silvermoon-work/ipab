import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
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

function readFirstLine(child, timeoutMs = 15_000) {
  return new Promise((resolve, reject) => {
    let stdoutBuf = "";
    let stderrBuf = "";
    const timer = setTimeout(() => {
      cleanup();
      reject(
        new Error(
          `Timed out waiting for ipab-hub serve ready output. stderr: ${stderrBuf}`,
        ),
      );
    }, timeoutMs);
    const onStdout = (chunk) => {
      stdoutBuf += chunk.toString("utf8");
      const idx = stdoutBuf.indexOf("\n");
      if (idx !== -1) {
        cleanup();
        resolve(stdoutBuf.slice(0, idx).trim());
      }
    };
    const onStderr = (chunk) => {
      stderrBuf += chunk.toString("utf8");
    };
    const onError = (err) => {
      cleanup();
      reject(err);
    };
    const onExit = (code, signal) => {
      cleanup();
      reject(
        new Error(
          `ipab-hub serve exited prematurely (code=${code}, signal=${signal}). stderr: ${stderrBuf}`,
        ),
      );
    };
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off("data", onStdout);
      child.stderr?.off("data", onStderr);
      child.off("error", onError);
      child.off("exit", onExit);
    };
    child.stdout?.on("data", onStdout);
    child.stderr?.on("data", onStderr);
    child.once("error", onError);
    child.once("exit", onExit);
  });
}

async function stopChild(child, timeoutMs = 10_000) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore if already exited
      }
    }, timeoutMs);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    try {
      child.kill("SIGTERM");
    } catch {
      clearTimeout(timer);
      resolve();
    }
  });
}

const names = JSON.parse(await readFile("smoke-packages.json", "utf8"));
assert.deepEqual([...names].sort(), [
  "@ipab/app-protocol",
  "@ipab/bundle",
  "@ipab/bundle-builder",
  "@ipab/cli",
  "@ipab/hub",
  "@ipab/hub-protocol",
  "@ipab/ipfs-store",
]);
const cliManifest = JSON.parse(
  await readFile(join("node_modules", "@ipab/cli", "package.json"), "utf8"),
);
const cliRequire = createRequire(
  await realpath(join("node_modules", "@ipab/cli", "package.json")),
);
assert.equal(cliManifest.dependencies["@ipab/app-sdk"], undefined);
const protocolManifestUrl = pathToFileURL(
  cliRequire.resolve("@ipab/app-protocol/package.json"),
);
assert.ok(
  (await realpath(protocolManifestUrl)).startsWith(
    `${await realpath("node_modules")}${sep}`,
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
const protocolRoot = await import("@ipab/app-protocol");
const protocolWire = await import("@ipab/app-protocol/protocol");
assert.equal(protocolRoot.IpabAbiError, protocolWire.IpabAbiError);
assert.throws(
  () => protocolWire.validateChannelPayload({ invalid: 1n }),
  protocolRoot.IpabAbiError,
);
for (const subpath of [".", "./protocol"]) {
  await import(
    new URL(protocolManifest.exports[subpath].import, protocolManifestUrl)
  );
}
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

        const { decodeBlocksFromCar } = await import("@ipab/hub-protocol");
        const { openBundle } = await import("@ipab/bundle");
        const blocks = await decodeBlocksFromCar(await readFile(carPath), {
          maxBlockBytes: 2 * 1024 * 1024,
          maxBatchCids: 1024,
        });
        const blockMap = new Map(
          blocks.map((block) => [block.cid.toV1().toString(), block.bytes]),
        );
        const rootBlock = blocks.find(
          (block) => block.cid.toV1().toString() === inspected.cid,
        );
        assert.ok(rootBlock, "sample.car must contain the inspected root CID");
        const opened = await openBundle(rootBlock.cid, {
          resolveCid: async (cid) => {
            const bytes = blockMap.get(cid.toV1().toString());
            if (!bytes) throw new Error(`Missing block ${cid.toString()}`);
            return bytes;
          },
        });
        assert.equal(opened.manifest.entry, "README.md");
        assert.equal(opened.validation.status, "schema-absent");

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
    if (name === "@ipab/hub") {
      const smokeDir = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-hub-smoke-"),
      );
      const smokeHome = join(smokeDir, "home");
      const hubDir = join(smokeDir, "hub");
      await mkdir(smokeHome, { recursive: true });
      const hubEnv = {
        ...process.env,
        HOME: smokeHome,
        USERPROFILE: smokeHome,
      };
      for (const key of [
        "IPAB_HUB_DIR",
        "IPAB_HUB_LISTEN",
        "IPAB_HUB_TRUST_PROXY",
        "IPAB_HUB_JOIN_CODE",
        "IPAB_HUB_NO_JOIN_REQUESTS",
        "IPAB_HUB_MAX_HISTORY",
        "IPAB_HUB_OWNER_KEY_FILE",
      ]) {
        delete hubEnv[key];
      }
      const binPath = join("node_modules", name, entry);
      let child;
      try {
        const initRes = spawnSync(
          process.execPath,
          [binPath, "init", "--dir", hubDir, "--name", "smoke-hub", "--json"],
          {
            encoding: "utf8",
            shell: false,
            timeout: 30_000,
            env: hubEnv,
          },
        );
        if (initRes.error) throw initRes.error;
        assert.equal(initRes.status, 0, initRes.stderr);
        const initJson = JSON.parse(initRes.stdout);
        assert.equal(typeof initJson.swarmId, "string");
        assert.ok(initJson.swarmId.length > 0);
        assert.equal(typeof initJson.headCid, "string");
        assert.match(initJson.headCid, /^bafy/);
        assert.equal(typeof initJson.hubPublicKey, "string");
        assert.ok(initJson.hubPublicKey.length > 0);
        assert.equal(typeof initJson.owner, "string");
        assert.ok(initJson.owner.length > 0);

        child = spawn(
          process.execPath,
          [
            binPath,
            "serve",
            "--dir",
            hubDir,
            "--listen",
            "127.0.0.1:0",
            "--json",
          ],
          {
            shell: false,
            stdio: ["ignore", "pipe", "pipe"],
            env: hubEnv,
          },
        );
        const readyLine = await readFirstLine(child);
        const readyJson = JSON.parse(readyLine);
        assert.equal(typeof readyJson.url, "string");
        assert.equal(readyJson.swarmId, initJson.swarmId);

        const { signHubHttpRequest } = await import("@ipab/hub-protocol");
        const ownerIdentity = JSON.parse(
          await readFile(
            join(smokeHome, ".ipab", "identity", "key.json"),
            "utf8",
          ),
        );
        const authHeader = await signHubHttpRequest({
          method: "GET",
          pathAndQuery: "/v1/info",
          swarmId: initJson.swarmId,
          bodyBytes: new Uint8Array(),
          identity: ownerIdentity,
        });
        const infoRes = await fetch(`${readyJson.url}/v1/info`, {
          headers: { authorization: authHeader },
        });
        assert.equal(infoRes.status, 200);
        const infoJson = await infoRes.json();
        assert.equal(infoJson.swarmId, initJson.swarmId);
      } finally {
        if (child) {
          await stopChild(child);
        }
        await rm(smokeDir, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      }
    }
  }
}
