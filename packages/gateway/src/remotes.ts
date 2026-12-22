import { randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, open, readFile, rename } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseStrictJson, RemoteError } from "@ipab/host-client";
import { validateIdentityAlias } from "./identity.js";

const REMOTE_ALIAS_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;

export interface RemoteAliasEntry {
  readonly alias: string;
  readonly origin: string;
  readonly deviceId: string;
  readonly identityRef: string;
  readonly createdAt: string;
}

interface RemotesFileSchema {
  readonly v: 1;
  readonly remotes: Record<string, RemoteAliasEntry>;
}

export function validateRemoteAlias(alias: string): string {
  if (!REMOTE_ALIAS_RE.test(alias) || alias === "." || alias === "..") {
    throw new RemoteError(
      `Invalid remote alias "${alias}"; expected 1-64 characters matching [A-Za-z0-9][A-Za-z0-9._-]*.`,
      "REMOTE_INVALID_ALIAS",
    );
  }
  return alias;
}

export function normalizeGatewayOrigin(rawOrigin: string): string {
  let url: URL;
  try {
    url = new URL(rawOrigin);
  } catch {
    throw new RemoteError(
      `Invalid remote gateway origin "${rawOrigin}".`,
      "REMOTE_INVALID_ORIGIN",
    );
  }
  if (url.protocol !== "https:") {
    throw new RemoteError(
      `Remote gateway origin must use https:// (got "${url.protocol}").`,
      "REMOTE_INVALID_ORIGIN",
    );
  }
  if (url.username || url.password || url.search || url.hash) {
    throw new RemoteError(
      `Remote gateway origin must not contain credentials, query, or fragment.`,
      "REMOTE_INVALID_ORIGIN",
    );
  }
  if (url.pathname !== "/" && url.pathname !== "") {
    throw new RemoteError(
      `Remote gateway origin must not contain a path (got "${url.pathname}").`,
      "REMOTE_INVALID_ORIGIN",
    );
  }
  return url.origin;
}

export function resolveRemotesFilePath(
  env: NodeJS.ProcessEnv = process.env,
  overridePath?: string,
): string {
  if (overridePath) {
    return resolve(overridePath);
  }
  if (env.IPAB_REMOTES_PATH) {
    return resolve(env.IPAB_REMOTES_PATH);
  }
  const home = env.HOME || env.USERPROFILE || homedir();
  return join(resolve(home), ".ipab", "remotes.json");
}

async function readRemotesFile(filePath: string): Promise<RemotesFileSchema> {
  let raw: Buffer;
  try {
    const st = await lstat(filePath);
    if (st.isSymbolicLink()) {
      throw new RemoteError(
        `Remotes registry must not be a symlink: ${filePath}`,
        "REMOTE_REGISTRY_INVALID",
      );
    }
    raw = await readFile(filePath);
  } catch (err) {
    if (
      typeof err === "object" &&
      err !== null &&
      "code" in err &&
      (err as { code?: unknown }).code === "ENOENT"
    ) {
      return { v: 1, remotes: {} };
    }
    throw err;
  }

  const parsed = parseStrictJson(raw, 512 * 1024);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new RemoteError(
      "remotes.json is malformed.",
      "REMOTE_REGISTRY_INVALID",
    );
  }
  const obj = parsed as Record<string, unknown>;
  if (
    obj.v !== 1 ||
    typeof obj.remotes !== "object" ||
    obj.remotes === null ||
    Array.isArray(obj.remotes)
  ) {
    throw new RemoteError(
      "remotes.json has invalid schema.",
      "REMOTE_REGISTRY_INVALID",
    );
  }
  return obj as unknown as RemotesFileSchema;
}

async function writeRemotesFile(
  filePath: string,
  data: RemotesFileSchema,
): Promise<void> {
  const dir = dirname(filePath);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const tmpPath = `${filePath}.tmp.${randomBytes(6).toString("hex")}`;
  const fh = await open(tmpPath, "wx", 0o600);
  try {
    await fh.writeFile(JSON.stringify(data, null, 2) + "\n", "utf8");
    await fh.sync();
  } finally {
    await fh.close();
  }
  if (process.platform !== "win32") {
    await chmod(tmpPath, 0o600);
  }
  await rename(tmpPath, filePath);
}

export async function listRemotes(options?: {
  readonly remotesPath?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<RemoteAliasEntry[]> {
  const filePath = resolveRemotesFilePath(options?.env, options?.remotesPath);
  const data = await readRemotesFile(filePath);
  return Object.values(data.remotes).sort((a, b) =>
    a.alias.localeCompare(b.alias),
  );
}

export async function getRemote(
  alias: string,
  options?: {
    readonly remotesPath?: string;
    readonly env?: NodeJS.ProcessEnv;
  },
): Promise<RemoteAliasEntry | null> {
  const clean = validateRemoteAlias(alias);
  const filePath = resolveRemotesFilePath(options?.env, options?.remotesPath);
  const data = await readRemotesFile(filePath);
  return data.remotes[clean] ?? null;
}

export async function addRemote(
  entry: {
    readonly alias: string;
    readonly origin: string;
    readonly deviceId: string;
    readonly identityRef: string;
  },
  options?: {
    readonly remotesPath?: string;
    readonly env?: NodeJS.ProcessEnv;
  },
): Promise<RemoteAliasEntry> {
  const alias = validateRemoteAlias(entry.alias);
  const origin = normalizeGatewayOrigin(entry.origin);
  if (!entry.deviceId.trim()) {
    throw new RemoteError(
      "Remote deviceId must be nonempty.",
      "REMOTE_INVALID_ALIAS",
    );
  }
  const identityRef = validateIdentityAlias(entry.identityRef);

  const filePath = resolveRemotesFilePath(options?.env, options?.remotesPath);
  const data = await readRemotesFile(filePath);
  if (alias in data.remotes) {
    throw new RemoteError(
      `Remote alias "${alias}" already exists; remove it first before adding again.`,
      "REMOTE_ALIAS_EXISTS",
    );
  }
  const record: RemoteAliasEntry = {
    alias,
    origin,
    deviceId: entry.deviceId,
    identityRef,
    createdAt: new Date().toISOString(),
  };
  const next: RemotesFileSchema = {
    v: 1,
    remotes: {
      ...data.remotes,
      [alias]: record,
    },
  };
  await writeRemotesFile(filePath, next);
  return record;
}

export async function removeRemote(
  alias: string,
  options?: {
    readonly remotesPath?: string;
    readonly env?: NodeJS.ProcessEnv;
  },
): Promise<boolean> {
  const clean = validateRemoteAlias(alias);
  const filePath = resolveRemotesFilePath(options?.env, options?.remotesPath);
  const data = await readRemotesFile(filePath);
  if (!(clean in data.remotes)) {
    return false;
  }
  const rest = { ...data.remotes };
  delete rest[clean];
  await writeRemotesFile(filePath, { v: 1, remotes: rest });
  return true;
}
