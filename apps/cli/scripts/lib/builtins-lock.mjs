import { createHash, randomBytes } from "node:crypto";
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";

export const DEFAULT_RELEASE_BASE_URL =
  "https://github.com/silvermoon-work/ipab-apps/releases/download/";

function isPlainRecord(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function sha256Hex(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function parseJsonMapEnv(env, name) {
  const raw = env[name]?.trim();
  if (!raw) return null;
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid JSON in ${name}: ${message}`, { cause: error });
  }
  if (!isPlainRecord(parsed)) {
    throw new Error(
      `${name} must be a JSON object mapping artifact IDs to strings.`,
    );
  }
  const map = {};
  for (const [key, value] of Object.entries(parsed)) {
    if (typeof value !== "string" || value.trim().length === 0) {
      throw new Error(`${name}["${key}"] must be a non-empty string.`);
    }
    map[key] = value.trim();
  }
  return map;
}

export function readBuiltinsLock(lockPath) {
  const parsed = JSON.parse(readFileSync(lockPath, "utf8"));
  if (!isPlainRecord(parsed) || parsed.schemaVersion !== 1) {
    throw new Error(
      `Unsupported builtins lockfile schemaVersion in ${lockPath}.`,
    );
  }
  if (!Array.isArray(parsed.artifacts) || parsed.artifacts.length === 0) {
    throw new Error(
      `Builtins lockfile ${lockPath} must contain a non-empty artifacts array.`,
    );
  }
  const ids = new Set();
  for (const artifact of parsed.artifacts) {
    if (!isPlainRecord(artifact)) {
      throw new Error(`Invalid artifact entry in ${lockPath}.`);
    }
    for (const field of [
      "id",
      "kind",
      "target",
      "version",
      "url",
      "sha256",
      "cid",
    ]) {
      if (
        typeof artifact[field] !== "string" ||
        artifact[field].trim().length === 0
      ) {
        throw new Error(
          `Missing or invalid "${field}" in builtins lockfile ${lockPath}.`,
        );
      }
    }
    if (artifact.kind !== "app" && artifact.kind !== "skill") {
      throw new Error(
        `Unsupported artifact kind "${artifact.kind}" for "${artifact.id}".`,
      );
    }
    if (
      artifact.target.includes("/") ||
      artifact.target.includes("\\") ||
      artifact.target.includes("..")
    ) {
      throw new Error(
        `Unsafe artifact target "${artifact.target}" for "${artifact.id}".`,
      );
    }
    if (!/^[a-f0-9]{64}$/.test(artifact.sha256)) {
      throw new Error(
        `Invalid sha256 "${artifact.sha256}" for "${artifact.id}".`,
      );
    }
    if (ids.has(artifact.id)) {
      throw new Error(`Duplicate artifact id "${artifact.id}" in ${lockPath}.`);
    }
    ids.add(artifact.id);
  }
  return parsed;
}

export function resolveCacheDir(repoRoot, env = process.env) {
  const configured = env.IPAB_BUILTIN_CACHE_DIR?.trim();
  if (configured) return resolve(configured);
  return join(repoRoot, ".cache", "builtins");
}

export function assertLocalOverridesAllowed(env = process.env) {
  const raw = env.IPAB_BUILTIN_LOCAL_OVERRIDES?.trim();
  if (raw && env.CI === "true") {
    throw new Error(
      "IPAB_BUILTIN_LOCAL_OVERRIDES is not allowed when CI=true.",
    );
  }
}

export function resolveArtifactSource(artifact, env = process.env) {
  assertLocalOverridesAllowed(env);

  const localOverrides = parseJsonMapEnv(env, "IPAB_BUILTIN_LOCAL_OVERRIDES");
  if (localOverrides && Object.hasOwn(localOverrides, artifact.id)) {
    return {
      localOverride: true,
      filePath: resolve(localOverrides[artifact.id]),
    };
  }

  const urlOverrides = parseJsonMapEnv(env, "IPAB_BUILTIN_URLS");
  if (urlOverrides && Object.hasOwn(urlOverrides, artifact.id)) {
    return {
      localOverride: false,
      url: urlOverrides[artifact.id],
    };
  }

  const baseUrlRaw = env.IPAB_BUILTIN_BASE_URL?.trim();
  if (baseUrlRaw) {
    const base = baseUrlRaw.replace(/\/+$/, "");
    if (artifact.url.startsWith(DEFAULT_RELEASE_BASE_URL)) {
      const suffix = artifact.url.slice(DEFAULT_RELEASE_BASE_URL.length);
      return { localOverride: false, url: `${base}/${suffix}` };
    }
    const releaseMatch = /\/releases\/download\/([^/]+\/[^/]+)$/.exec(
      artifact.url,
    );
    const suffix = releaseMatch ? releaseMatch[1] : artifact.target;
    return { localOverride: false, url: `${base}/${suffix}` };
  }

  return { localOverride: false, url: artifact.url };
}

export async function ensureBuiltinArtifact(
  artifact,
  { destDir, cacheDir, env = process.env, fetchImpl = globalThis.fetch },
) {
  const source = resolveArtifactSource(artifact, env);
  const targetPath = join(destDir, artifact.target);
  mkdirSync(destDir, { recursive: true });

  if (source.localOverride) {
    if (!existsSync(source.filePath)) {
      throw new Error(
        `Local override for built-in "${artifact.id}" does not exist: ${source.filePath}`,
      );
    }
    cpSync(source.filePath, targetPath, { force: true });
    return {
      artifact,
      targetPath,
      sourcePath: source.filePath,
      localOverride: true,
      cacheHit: false,
    };
  }

  const cachePath = join(cacheDir, `${artifact.sha256}.car`);
  if (existsSync(cachePath)) {
    const cachedBytes = readFileSync(cachePath);
    const actualSha = sha256Hex(cachedBytes);
    if (actualSha !== artifact.sha256) {
      throw new Error(
        `SHA-256 mismatch for cached built-in "${artifact.id}" at ${cachePath}: expected ${artifact.sha256}, got ${actualSha}.`,
      );
    }
    cpSync(cachePath, targetPath, { force: true });
    return {
      artifact,
      targetPath,
      sourcePath: cachePath,
      localOverride: false,
      cacheHit: true,
    };
  }

  const response = await fetchImpl(source.url, { redirect: "follow" });
  if (!response.ok) {
    throw new Error(
      `Failed to download built-in "${artifact.id}" from ${source.url}: HTTP ${response.status} ${response.statusText}`.trim(),
    );
  }
  const bytes = new Uint8Array(await response.arrayBuffer());
  const actualSha = sha256Hex(bytes);
  if (actualSha !== artifact.sha256) {
    throw new Error(
      `SHA-256 mismatch for downloaded built-in "${artifact.id}" from ${source.url}: expected ${artifact.sha256}, got ${actualSha}.`,
    );
  }

  mkdirSync(cacheDir, { recursive: true });
  const tmpPath = join(
    cacheDir,
    `${artifact.sha256}.car.tmp-${process.pid}-${randomBytes(6).toString("hex")}`,
  );
  try {
    writeFileSync(tmpPath, bytes);
    renameSync(tmpPath, cachePath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }

  cpSync(cachePath, targetPath, { force: true });
  return {
    artifact,
    targetPath,
    sourcePath: cachePath,
    localOverride: false,
    cacheHit: false,
  };
}

export async function syncLockedBuiltins({
  lockPath,
  destDir,
  repoRoot,
  env = process.env,
  fetchImpl = globalThis.fetch,
}) {
  assertLocalOverridesAllowed(env);
  const lock = readBuiltinsLock(lockPath);
  const cacheDir = resolveCacheDir(repoRoot, env);
  const results = new Map();
  for (const artifact of lock.artifacts) {
    const result = await ensureBuiltinArtifact(artifact, {
      destDir,
      cacheDir,
      env,
      fetchImpl,
    });
    results.set(artifact.id, result);
  }
  return { lock, results, cacheDir };
}
