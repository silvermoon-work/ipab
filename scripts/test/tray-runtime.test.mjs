import assert from "node:assert/strict";
import {
  access,
  mkdir,
  mkdtemp,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { copyInstallRuntime } from "../../apps/tray/scripts/lib/runtime.mjs";

test(
  "Windows preview packaging fails before writing a manifest without the Host supervisor source",
  { skip: process.platform !== "win32" },
  async () => {
    const root = await mkdtemp(join(tmpdir(), "ipab-tray-missing-source-"));
    try {
      const cli = join(root, "apps", "cli");
      const tray = join(root, "apps", "tray");
      const host = join(root, "packages", "host");
      const output = join(root, "preview");
      for (const [path, name, dependencies] of [
        [cli, "@ipab/cli", {}],
        [tray, "@ipab/tray", { "@ipab/host": "workspace:*" }],
        [host, "@ipab/host", {}],
      ]) {
        await mkdir(join(path, "dist"), { recursive: true });
        await writeFile(
          join(path, "package.json"),
          JSON.stringify({ name, dependencies }),
        );
      }
      await writeFile(join(cli, "dist", "main.js"), "");
      const scope = join(tray, "node_modules", "@ipab");
      await mkdir(scope, { recursive: true });
      await symlink(host, join(scope, "host"), "junction");

      await assert.rejects(copyInstallRuntime(tray, output), {
        code: "ENOENT",
        path: join(host, "src", "windows-host-supervisor.cs"),
      });
      await assert.rejects(access(join(output, "runtime-manifest.json")), {
        code: "ENOENT",
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
