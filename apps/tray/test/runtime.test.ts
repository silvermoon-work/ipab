import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  mkdir,
  mkdtemp,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runtimeInputs } from "../src/runtime.js";

const directories: string[] = [];
const supervisor = "node_modules/@ipab/host/src/windows-host-supervisor.cs";

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const dir of directories.splice(0).reverse())
    await rm(dir, { recursive: true, force: true });
});

async function preview(
  includeSupervisor = process.platform === "win32",
  parent = "dist",
) {
  await mkdir("dist", { recursive: true });
  const root = await realpath(await mkdtemp(join(parent, "runtime-test-")));
  directories.push(root);
  const nodeBin = await realpath(process.execPath);
  const entry = "cli/dist/main.js";
  const manager = "node_modules/@ipab/host/dist/l1-os-service-manager.js";
  const transitive = "node_modules/@ipab/host-client/dist/index.js";
  const kernel = `node_modules/@ipab/kernel-fixture/bin/ipab-kernel${process.platform === "win32" ? ".exe" : ""}`;
  const toPath = (relative: string) => join(root, ...relative.split("/"));
  const files: Record<string, string> = {};
  const required = [entry, manager, transitive, kernel];
  if (includeSupervisor) required.push(supervisor);
  for (const relative of required) {
    const file = toPath(relative);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, relative, { mode: 0o700 });
    files[relative] = createHash("sha256").update(relative).digest("hex");
  }
  await writeFile(toPath("node-version.txt"), `${process.version}\n`);
  await writeFile(toPath("node-path.txt"), `${nodeBin}\n`);
  await writeFile(
    toPath("runtime-manifest.json"),
    JSON.stringify({
      platform: process.platform,
      arch: process.arch,
      kernel,
      files,
    }),
  );
  return { root, nodeBin, entry, manager, kernel, transitive, toPath };
}

describe("preview installation runtime", { tags: ["unit"] }, () => {
  it("binds the CLI, working Node and target kernel regardless of overrides", async () => {
    const artifact = await preview();
    vi.stubEnv("IPAB_KERNEL_BIN", artifact.toPath(artifact.manager));
    await expect(runtimeInputs(artifact.root)).resolves.toEqual({
      entry: artifact.toPath(artifact.entry),
      nodeBin: artifact.nodeBin,
      kernelBin: artifact.toPath(artifact.kernel),
    });
    await writeFile(
      artifact.toPath("node-path.txt"),
      artifact.toPath(artifact.manager),
    );
    await expect(runtimeInputs(artifact.root)).rejects.toThrow(
      "RUNTIME_UNAVAILABLE",
    );
  });

  it("detects modified and missing transitive dependencies on subsequent checks", async () => {
    const artifact = await preview();
    await runtimeInputs(artifact.root);
    await writeFile(artifact.toPath(artifact.transitive), "changed");
    await expect(runtimeInputs(artifact.root)).rejects.toThrow(
      "RUNTIME_UNAVAILABLE",
    );
    await writeFile(artifact.toPath(artifact.transitive), artifact.transitive);
    await runtimeInputs(artifact.root);
    await rm(artifact.toPath(artifact.transitive));
    await expect(runtimeInputs(artifact.root)).rejects.toThrow(
      "RUNTIME_UNAVAILABLE",
    );
  });

  it.skipIf(process.platform !== "win32")(
    "returns canonical runtime paths through a Windows directory alias",
    async () => {
      const parent = await realpath(
        await mkdtemp(join(tmpdir(), "ipab-tray-runtime-parent-")),
      );
      directories.push(parent);
      const short = execFileSync(
        process.env.ComSpec ?? "cmd.exe",
        ["/d", "/u", "/c", "for %I in (.) do @echo %~sI"],
        { cwd: parent, encoding: "utf16le", windowsHide: true },
      ).trim();
      // Volumes without 8.3 names still exercise a noncanonical spelling.
      const alias =
        short.toLowerCase() === parent.toLowerCase()
          ? join(dirname(parent), basename(parent).toUpperCase())
          : short;
      const artifact = await preview(true, parent);
      const aliasRoot = join(alias, basename(artifact.root));
      expect(aliasRoot).not.toBe(artifact.root);
      expect(await realpath(aliasRoot)).toBe(artifact.root);
      await expect(runtimeInputs(aliasRoot)).resolves.toEqual({
        entry: artifact.toPath(artifact.entry),
        nodeBin: artifact.nodeBin,
        kernelBin: artifact.toPath(artifact.kernel),
      });
    },
  );

  it.each([false, true])(
    "rejects a redirected runtime root (via ancestor: %s)",
    async (viaAncestor) => {
      const artifact = await preview();
      const external = await realpath(
        await mkdtemp(join("dist", "runtime-link-")),
      );
      directories.push(external);
      const link = join(external, "redirect");
      await symlink(
        viaAncestor ? dirname(artifact.root) : artifact.root,
        link,
        process.platform === "win32" ? "junction" : "dir",
      );
      await expect(
        runtimeInputs(viaAncestor ? join(link, basename(artifact.root)) : link),
      ).rejects.toThrow("RUNTIME_UNAVAILABLE");
    },
  );

  it.skipIf(process.platform !== "win32")(
    "rejects a Windows preview missing the supervisor, even if the inventory omits it",
    async () => {
      const incomplete = await preview(false);
      await expect(runtimeInputs(incomplete.root)).rejects.toMatchObject({
        message: "RUNTIME_UNAVAILABLE",
        cause: { message: "Invalid runtime manifest" },
      });

      const complete = await preview();
      await runtimeInputs(complete.root);
      await rm(complete.toPath(supervisor));
      await expect(runtimeInputs(complete.root)).rejects.toMatchObject({
        message: "RUNTIME_UNAVAILABLE",
        cause: { message: `Missing runtime file: ${supervisor}` },
      });
    },
  );

  it("rejects an external link even with unchanged payload bytes", async () => {
    const artifact = await preview();
    const host = artifact.toPath("node_modules/@ipab/host");
    const external = await realpath(
      await mkdtemp(join("dist", "runtime-outside-")),
    );
    directories.push(external);
    const moved = join(external, "host");
    await rename(host, moved);
    await symlink(
      moved,
      host,
      process.platform === "win32" ? "junction" : "dir",
    );
    await expect(runtimeInputs(artifact.root)).rejects.toThrow(
      "RUNTIME_UNAVAILABLE",
    );
  });

  it("rejects invalid manifests, extra files, wrong node versions, and oversized settings", async () => {
    const artifact = await preview();
    await writeFile(artifact.toPath("cli/dist/unexpected.js"), "extra");
    await expect(runtimeInputs(artifact.root)).rejects.toThrow(
      "RUNTIME_UNAVAILABLE",
    );
    await rm(artifact.toPath("cli/dist/unexpected.js"));

    await writeFile(artifact.toPath("node-version.txt"), "v0.0.0\n");
    await expect(runtimeInputs(artifact.root)).rejects.toThrow(
      "RUNTIME_UNAVAILABLE",
    );
    await writeFile(artifact.toPath("node-version.txt"), "x".repeat(256));
    await expect(runtimeInputs(artifact.root)).rejects.toThrow(
      "RUNTIME_UNAVAILABLE",
    );
    await writeFile(
      artifact.toPath("node-version.txt"),
      `${process.version}\n`,
    );

    await writeFile(
      artifact.toPath("runtime-manifest.json"),
      JSON.stringify({ platform: "other", arch: process.arch, files: {} }),
    );
    await expect(runtimeInputs(artifact.root)).rejects.toThrow(
      "RUNTIME_UNAVAILABLE",
    );
    await writeFile(
      artifact.toPath("runtime-manifest.json"),
      JSON.stringify({
        platform: process.platform,
        arch: process.arch,
        kernel: "bad/kernel",
        files: {},
      }),
    );
    await expect(runtimeInputs(artifact.root)).rejects.toThrow(
      "RUNTIME_UNAVAILABLE",
    );
    await writeFile(
      artifact.toPath("runtime-manifest.json"),
      JSON.stringify({
        platform: process.platform,
        arch: process.arch,
        kernel: artifact.kernel,
        files: {
          [artifact.entry]: "not-hex",
          [artifact.manager]: "not-hex",
          [artifact.kernel]: "not-hex",
          ...(process.platform === "win32" ? { [supervisor]: "not-hex" } : {}),
        },
      }),
    );
    await expect(runtimeInputs(artifact.root)).rejects.toThrow(
      "RUNTIME_UNAVAILABLE",
    );
  });
});
