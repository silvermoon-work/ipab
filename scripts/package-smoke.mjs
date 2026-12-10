import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

const names = JSON.parse(await readFile("smoke-packages.json", "utf8"));
assert.equal(names.length, 9);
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
      const stateDir = await mkdtemp(
        join(await realpath(tmpdir()), "ipab-builtin-smoke-"),
      );
      try {
        const storeConfig = join(stateDir, "store.json");
        await writeFile(
          storeConfig,
          JSON.stringify({
            backend: "local",
            dataDir: join(stateDir, "blocks"),
          }),
        );
        const pins = spawnSync(
          process.execPath,
          [
            join("node_modules", name, entry),
            "--state-dir",
            join(stateDir, "state"),
            "--json",
            "pin",
            "list",
          ],
          {
            encoding: "utf8",
            shell: false,
            timeout: 30_000,
            env: { ...process.env, TASK_CONTENT_CONFIG: storeConfig },
          },
        );
        if (pins.error) throw pins.error;
        assert.equal(pins.status, 0, pins.stderr);
        const builtins = JSON.parse(pins.stdout).builtins;
        assert.deepEqual(
          builtins.map((item) => ({
            name: item.name,
            kind: item.kind,
            builtin: item.builtin,
          })),
          [
            {
              name: "builtin:app.swarm-explorer",
              kind: "bundle",
              builtin: true,
            },
            {
              name: "builtin:app.system-console",
              kind: "bundle",
              builtin: true,
            },
          ],
        );
        for (const item of builtins) assert.match(item.cid, /^bafy/);
        const { readCar } = await import(
          new URL(
            "./dist/authoring.js",
            new URL(`./node_modules/${name}/`, import.meta.url),
          )
        );
        const { openBundle } = await import("@ipab/bundle");
        const seed = await readCar(
          join("node_modules", name, "dist", "builtins", "skill.ipab.car"),
          {},
        );
        const skill = await openBundle(seed.root, {
          resolveCid: seed.resolveCid,
        });
        assert.equal(skill.manifest.entry, "SKILL.md");
        assert.equal(skill.validation.status, "validated");
      } finally {
        await rm(stateDir, { recursive: true, force: true });
      }
    }
  }
}
