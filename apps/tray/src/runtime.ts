import { createHash } from "node:crypto";
import { constants, statSync } from "node:fs";
import {
  access,
  lstat,
  open,
  readdir,
  readFile,
  realpath,
} from "node:fs/promises";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const defaultResources = fileURLToPath(new URL("../", import.meta.url));
const entry = "cli/dist/main.js";
const manager = "node_modules/@ipab/host/dist/l1-os-service-manager.js";
const windowsSupervisor =
  "node_modules/@ipab/host/src/windows-host-supervisor.cs";
const requiredFiles =
  process.platform === "win32"
    ? [entry, manager, windowsSupervisor]
    : [entry, manager];
const maxManifestSize = 4 * 1024 * 1024;
const maxEntries = 30_000;

function fileVersion(stat: Awaited<ReturnType<typeof inspect>>) {
  return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}`;
}

function fingerprint(stat: Awaited<ReturnType<typeof inspect>>) {
  return `${fileVersion(stat)}:${stat.ctimeNs}`;
}

const startedNode = fingerprint(statSync(process.execPath, { bigint: true }));
const verified = new Map<string, { fingerprint: string; digest: string }>();

function unavailable(detail: string): never {
  throw new Error(detail);
}

async function inspect(path: string, directory: boolean) {
  const stat = await lstat(path, { bigint: true });
  if (
    !(directory ? stat.isDirectory() : stat.isFile()) ||
    (process.platform !== "win32" &&
      ((stat.uid !== 0n && stat.uid !== BigInt(process.geteuid?.() ?? -1)) ||
        (stat.mode & 0o022n) !== 0n))
  ) {
    unavailable(`Unsafe runtime path: ${path}`);
  }
  return stat;
}

async function runtimeRoot(path: string) {
  const absolute = resolve(path);
  await inspect(absolute, true);
  const canonical = await realpath(absolute);
  if (canonical === absolute) return canonical;
  const { root } = parse(absolute);
  if (
    process.platform !== "win32" ||
    root.toLowerCase() !== parse(canonical).root.toLowerCase()
  ) {
    unavailable("Unsafe runtime resources");
  }
  // Windows expands 8.3 names, but a junction in any ancestor can also
  // change the real path. Inspect the original spelling before using it.
  for (
    let parent = dirname(absolute);
    parent !== dirname(parent);
    parent = dirname(parent)
  ) {
    await inspect(parent, true);
  }
  return canonical;
}

async function readSetting(path: string, limit: number) {
  if ((await inspect(path, false)).size > BigInt(limit))
    unavailable("Runtime settings too large");
  const text = await readFile(path, "utf8");
  if (Buffer.byteLength(text) > limit)
    unavailable("Runtime settings too large");
  return text;
}

function artifactPath(path: string): boolean {
  return path
    .split("/")
    .every(
      (part) =>
        part !== "." &&
        part !== ".." &&
        /^[^\\/:*?"<>|]+$/.test(part) &&
        !Array.from(part).some((character) => character.charCodeAt(0) < 32),
    );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

async function checkFiles(resources: string, files: Record<string, unknown>) {
  const missing = new Set(Object.keys(files));
  if (missing.size > maxEntries) unavailable("Runtime inventory too large");
  let checked = 0;

  const pending = ["cli", "node_modules"].map((relative) => ({
    absolute: join(resources, relative),
    relative,
    directory: true,
    depth: 0,
  }));
  while (pending.length !== 0) {
    const batch = pending.splice(-32);
    checked += batch.length;
    if (checked > maxEntries) unavailable("Runtime inventory too large");
    await Promise.all(
      batch.map(async ({ absolute, relative, directory, depth }) => {
        if (depth > 50 || !artifactPath(relative))
          unavailable(`Unsafe runtime inventory path: ${relative}`);
        const stat = await inspect(absolute, directory);
        if (directory) {
          for (const item of await readdir(absolute, { withFileTypes: true })) {
            pending.push({
              absolute: join(absolute, item.name),
              relative: `${relative}/${item.name}`,
              directory: item.isDirectory(),
              depth: depth + 1,
            });
          }
          return;
        }
        const digest = files[relative];
        if (
          !missing.delete(relative) ||
          typeof digest !== "string" ||
          !/^[0-9a-f]{64}$/.test(digest)
        ) {
          unavailable(`Unexpected runtime file: ${relative}`);
        }
        const before = fingerprint(stat);
        const prior = verified.get(absolute);
        if (prior?.fingerprint === before && prior.digest === digest) return;
        const file = await open(absolute, "r");
        try {
          const opened = await file.stat({ bigint: true });
          const baseline = fingerprint(opened);
          // A read-only open can advance ctime on Windows. Verify the same
          // file was opened, then use its full fingerprint for hashing and caching.
          if (
            process.platform === "win32"
              ? fileVersion(opened) !== fileVersion(stat)
              : baseline !== before
          ) {
            unavailable(`Modified runtime file: ${relative}`);
          }
          const hash = createHash("sha256");
          for await (const chunk of file.createReadStream({
            autoClose: false,
          })) {
            hash.update(chunk as Uint8Array);
          }
          if (
            hash.digest("hex") !== digest ||
            fingerprint(await inspect(absolute, false)) !== baseline
          ) {
            unavailable(`Modified runtime file: ${relative}`);
          }
          if (verified.size >= maxEntries) verified.clear();
          verified.set(absolute, { fingerprint: baseline, digest });
        } finally {
          await file.close();
        }
      }),
    );
  }
  if (missing.size !== 0)
    unavailable(`Missing runtime file: ${missing.values().next().value ?? ""}`);
}

export async function runtimeInputs(resources = defaultResources) {
  try {
    resources = await runtimeRoot(resources);
    const manifest: unknown = JSON.parse(
      await readSetting(
        join(resources, "runtime-manifest.json"),
        maxManifestSize,
      ),
    );
    if (
      !isRecord(manifest) ||
      manifest.platform !== process.platform ||
      manifest.arch !== process.arch ||
      !isRecord(manifest.files) ||
      typeof manifest.kernel !== "string" ||
      !artifactPath(manifest.kernel) ||
      !manifest.kernel.startsWith("node_modules/@ipab/kernel-") ||
      !manifest.kernel.endsWith(
        process.platform === "win32"
          ? "/bin/ipab-kernel.exe"
          : "/bin/ipab-kernel",
      ) ||
      ![...requiredFiles, manifest.kernel].every((path) =>
        Object.hasOwn(manifest.files as object, path),
      )
    ) {
      unavailable("Invalid runtime manifest");
    }

    const nodeBin = (
      await readSetting(join(resources, "node-path.txt"), 4096)
    ).trim();
    if (
      !isAbsolute(nodeBin) ||
      nodeBin !== (await realpath(process.execPath)) ||
      fingerprint(await inspect(nodeBin, false)) !== startedNode ||
      (await readSetting(join(resources, "node-version.txt"), 128)).trim() !==
        process.version
    ) {
      unavailable("Wrong bound Node or version");
    }

    await checkFiles(resources, manifest.files);
    const kernelBin = join(resources, ...manifest.kernel.split("/"));
    await access(kernelBin, constants.R_OK | constants.X_OK);
    return { entry: join(resources, ...entry.split("/")), nodeBin, kernelBin };
  } catch (cause) {
    throw new Error("RUNTIME_UNAVAILABLE", { cause });
  }
}
