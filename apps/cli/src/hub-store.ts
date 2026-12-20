import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, stat, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { LOCAL_SWARM_ALIAS } from "./config.js";
import { HostError } from "./host-error.js";

const WINDOWS_RENAME_RETRY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);
const DEFAULT_RENAME_MAX_ATTEMPTS = 8;
const DEFAULT_LOCK_STALE_MS = 30_000;
const DEFAULT_LOCK_TIMEOUT_MS = 10_000;

function isProcessAlive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (cause) {
    const code = (cause as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

async function sleepMs(ms: number): Promise<void> {
  await new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });
}

export async function renameReplacingWithRetry(
  src: string,
  dest: string,
  options?: {
    readonly maxAttempts?: number;
    readonly initialDelayMs?: number;
    readonly renameFn?: (from: string, to: string) => Promise<void>;
  },
): Promise<void> {
  const maxAttempts = options?.maxAttempts ?? DEFAULT_RENAME_MAX_ATTEMPTS;
  const renameFn = options?.renameFn ?? rename;
  let delayMs = options?.initialDelayMs ?? 10;
  for (let attempt = 1; ; attempt++) {
    try {
      await renameFn(src, dest);
      return;
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException | undefined)?.code;
      if (
        attempt >= maxAttempts ||
        !code ||
        !WINDOWS_RENAME_RETRY_CODES.has(code)
      ) {
        throw cause;
      }
      await sleepMs(delayMs);
      delayMs = Math.min(delayMs * 2, 100);
    }
  }
}

export async function withFileLock<T>(
  lockPath: string,
  fn: () => Promise<T>,
  options?: {
    readonly staleMs?: number;
    readonly timeoutMs?: number;
    readonly initialDelayMs?: number;
  },
): Promise<T> {
  await mkdir(dirname(lockPath), { recursive: true });
  const staleMs = options?.staleMs ?? DEFAULT_LOCK_STALE_MS;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  let delayMs = options?.initialDelayMs ?? 10;
  let acquired = false;
  while (!acquired) {
    try {
      const handle = await open(lockPath, "wx", 0o600);
      try {
        await handle.writeFile(
          JSON.stringify({ pid: process.pid, createdAt: Date.now() }),
          "utf8",
        );
      } finally {
        await handle.close();
      }
      acquired = true;
    } catch (cause) {
      const code = (cause as NodeJS.ErrnoException | undefined)?.code;
      if (code !== "EEXIST") throw cause;
      let stale = false;
      try {
        const info = await stat(lockPath);
        if (Date.now() - info.mtimeMs >= staleMs) {
          stale = true;
        } else {
          const text = await readFile(lockPath, "utf8").catch(() => "");
          if (text) {
            try {
              const parsed = JSON.parse(text) as { pid?: unknown };
              if (
                typeof parsed.pid === "number" &&
                !isProcessAlive(parsed.pid)
              ) {
                stale = true;
              }
            } catch {
              // Lock file may still be mid-write; retry shortly.
            }
          }
        }
      } catch (statCause) {
        const statCode = (statCause as NodeJS.ErrnoException | undefined)?.code;
        if (statCode === "ENOENT") continue;
      }
      if (stale) {
        await unlink(lockPath).catch(() => {});
        continue;
      }
      if (Date.now() >= deadline) {
        throw new HostError(
          `Timed out waiting for file lock at ${lockPath}.`,
          1,
          "LOCK_TIMEOUT",
        );
      }
      await sleepMs(delayMs);
      delayMs = Math.min(delayMs * 2, 100);
    }
  }
  try {
    return await fn();
  } finally {
    await unlink(lockPath).catch(() => {});
  }
}

export async function atomicWriteJsonDurable(
  path: string,
  data: unknown,
  options?: {
    readonly renameFn?: (from: string, to: string) => Promise<void>;
  },
): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  const handle = await open(tmp, "wx", 0o600);
  try {
    await handle.writeFile(`${JSON.stringify(data, null, 2)}\n`, "utf8");
    await handle.sync();
  } catch (cause) {
    await handle.close().catch(() => {});
    await unlink(tmp).catch(() => {});
    throw cause;
  }
  await handle.close();
  try {
    await renameReplacingWithRetry(tmp, path, {
      ...(options?.renameFn ? { renameFn: options.renameFn } : {}),
    });
  } catch (cause) {
    await unlink(tmp).catch(() => {});
    throw cause;
  }
}

export interface HubSwarmEntry {
  alias: string;
  url: string;
  owner: string;
  swarmId?: string;
  knownAuthorityEpoch: number;
  lastSeq?: number;
  lastHeadCid?: string;
}

interface HubSwarmsFile {
  v: 1;
  defaultAlias?: string | null;
  swarms: HubSwarmEntry[];
}

export function hubSwarmsPath(stateDir: string): string {
  return join(stateDir, "hub-swarms.json");
}

function normalizeStoreHubUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new HostError(`Invalid Hub URL: ${raw}`, 2, "INVALID_ARGUMENT");
  }
  const host = url.hostname.toLowerCase();
  const isLoopback =
    host === "127.0.0.1" || host === "localhost" || host === "[::1]";
  const validProtocol =
    url.protocol === "https:" || (url.protocol === "http:" && isLoopback);
  if (
    !validProtocol ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  ) {
    throw new HostError(
      "Hub URL must be an HTTPS origin (HTTP allowed only for loopback) without credentials, query, or fragment.",
      2,
      "INVALID_ARGUMENT",
    );
  }
  const trimmedPath = url.pathname.replace(/\/+$/, "");
  return `${url.origin}${trimmedPath}`;
}

export function isValidHubSwarmAlias(value: string): boolean {
  return value.length > 0 && value.length <= 64 && !/[\s/\\]/.test(value);
}

export function normalizeHubRegistrationAlias(raw: string): string {
  const alias = raw.trim();
  if (alias === LOCAL_SWARM_ALIAS) {
    throw new HostError(
      `Swarm alias "${LOCAL_SWARM_ALIAS}" is reserved for the built-in local Swarm. Choose another --alias.`,
      1,
      "RESERVED_SWARM_ALIAS",
      "hub",
    );
  }
  if (!isValidHubSwarmAlias(alias)) {
    throw new HostError(
      `Invalid Hub Swarm alias "${raw}".`,
      2,
      "INVALID_ARGUMENT",
    );
  }
  return alias;
}

function normalizeEntry(raw: HubSwarmEntry): HubSwarmEntry {
  const alias = normalizeHubRegistrationAlias(raw.alias);
  const url = normalizeStoreHubUrl(raw.url);
  const owner = raw.owner.trim();
  if (!owner) {
    throw new HostError(
      "Hub Swarm owner public key is required.",
      2,
      "INVALID_ARGUMENT",
    );
  }
  const knownAuthorityEpoch =
    Number.isSafeInteger(raw.knownAuthorityEpoch) &&
    raw.knownAuthorityEpoch >= 1
      ? raw.knownAuthorityEpoch
      : 1;
  return {
    alias,
    url,
    owner,
    ...(raw.swarmId ? { swarmId: raw.swarmId } : {}),
    knownAuthorityEpoch,
    ...(raw.lastSeq !== undefined ? { lastSeq: raw.lastSeq } : {}),
    ...(raw.lastHeadCid !== undefined ? { lastHeadCid: raw.lastHeadCid } : {}),
  };
}

async function readStoreFile(stateDir: string): Promise<HubSwarmsFile> {
  const path = hubSwarmsPath(stateDir);
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch (cause) {
    if (
      typeof cause === "object" &&
      cause !== null &&
      "code" in cause &&
      (cause as { code?: unknown }).code === "ENOENT"
    ) {
      return { v: 1, defaultAlias: null, swarms: [] };
    }
    throw cause;
  }
  const raw: unknown = JSON.parse(text);
  if (
    !raw ||
    typeof raw !== "object" ||
    !Array.isArray((raw as Partial<HubSwarmsFile>).swarms)
  ) {
    throw new HostError(`Corrupted Hub swarms registry at ${path}.`);
  }
  const parsed = raw as Partial<HubSwarmsFile>;
  const swarms = parsed.swarms!;
  return {
    v: 1,
    defaultAlias:
      typeof parsed.defaultAlias === "string" ? parsed.defaultAlias : null,
    swarms: swarms.map((entry) => normalizeEntry(entry)),
  };
}

async function writeStoreFile(
  stateDir: string,
  data: HubSwarmsFile,
): Promise<void> {
  await atomicWriteJsonDurable(hubSwarmsPath(stateDir), data);
}

function hubSwarmsLockPath(stateDir: string): string {
  return `${hubSwarmsPath(stateDir)}.lock`;
}

export async function listHubSwarms(
  stateDir: string,
): Promise<HubSwarmEntry[]> {
  const file = await readStoreFile(stateDir);
  return file.swarms;
}

export async function getHubSwarm(
  stateDir: string,
  alias: string,
): Promise<HubSwarmEntry | undefined> {
  const file = await readStoreFile(stateDir);
  return file.swarms.find((entry) => entry.alias === alias);
}

export async function saveHubSwarm(
  stateDir: string,
  entry: HubSwarmEntry,
): Promise<HubSwarmEntry> {
  const normalized = normalizeEntry(entry);
  return withFileLock(hubSwarmsLockPath(stateDir), async () => {
    const file = await readStoreFile(stateDir);
    const idx = file.swarms.findIndex(
      (item) => item.alias === normalized.alias,
    );
    if (idx >= 0) {
      const prev = file.swarms[idx]!;
      if (prev.owner !== normalized.owner) {
        throw new HostError(
          `Hub Swarm alias "${normalized.alias}" is already bound to a different Owner (${prev.owner}). Remove it first with "ipab swarm rm ${normalized.alias}" or choose a different --alias.`,
          3,
          "ALIAS_CONFLICT",
        );
      }
      if (
        prev.swarmId &&
        normalized.swarmId &&
        prev.swarmId !== normalized.swarmId
      ) {
        throw new HostError(
          `Hub Swarm alias "${normalized.alias}" is already bound to swarmId "${prev.swarmId}" (got "${normalized.swarmId}"). Remove it first with "ipab swarm rm ${normalized.alias}" or choose a different --alias.`,
          3,
          "ALIAS_CONFLICT",
        );
      }
      file.swarms[idx] = {
        ...prev,
        ...normalized,
        knownAuthorityEpoch: Math.max(
          prev.knownAuthorityEpoch,
          normalized.knownAuthorityEpoch,
        ),
      };
    } else {
      file.swarms.push(normalized);
    }
    await writeStoreFile(stateDir, file);
    return idx >= 0 ? file.swarms[idx]! : normalized;
  });
}

export async function removeHubSwarm(
  stateDir: string,
  aliasOrUrl: string,
): Promise<HubSwarmEntry | undefined> {
  return withFileLock(hubSwarmsLockPath(stateDir), async () => {
    const file = await readStoreFile(stateDir);
    let normalizedUrl: string | undefined;
    try {
      normalizedUrl = normalizeStoreHubUrl(aliasOrUrl);
    } catch {
      normalizedUrl = undefined;
    }
    const idx = file.swarms.findIndex(
      (entry) =>
        entry.alias === aliasOrUrl ||
        (normalizedUrl !== undefined && entry.url === normalizedUrl) ||
        entry.swarmId === aliasOrUrl,
    );
    if (idx === -1) return undefined;
    const [removed] = file.swarms.splice(idx, 1);
    if (file.defaultAlias === removed!.alias) {
      file.defaultAlias = null;
    }
    await writeStoreFile(stateDir, file);
    return removed;
  });
}

export async function resolveHubSwarm(
  stateDir: string,
  reference: string,
): Promise<HubSwarmEntry | undefined> {
  const file = await readStoreFile(stateDir);
  const byAlias = file.swarms.find((entry) => entry.alias === reference);
  if (byAlias) return byAlias;
  let normalizedUrl: string | undefined;
  try {
    normalizedUrl = normalizeStoreHubUrl(reference);
  } catch {
    normalizedUrl = undefined;
  }
  if (normalizedUrl) {
    const byUrl = file.swarms.find((entry) => entry.url === normalizedUrl);
    if (byUrl) return byUrl;
  }
  return file.swarms.find((entry) => entry.swarmId === reference);
}

export async function getDefaultHubSwarmAlias(
  stateDir: string,
): Promise<string | null> {
  const file = await readStoreFile(stateDir);
  if (!file.defaultAlias) return null;
  return file.swarms.some((entry) => entry.alias === file.defaultAlias)
    ? file.defaultAlias
    : null;
}

export async function readRawDefaultHubSwarmAlias(
  stateDir: string,
): Promise<string | null> {
  const file = await readStoreFile(stateDir);
  const trimmed = file.defaultAlias?.trim();
  return trimmed ? trimmed : null;
}

export async function setDefaultHubSwarmAlias(
  stateDir: string,
  alias: string | null,
): Promise<void> {
  await withFileLock(hubSwarmsLockPath(stateDir), async () => {
    const file = await readStoreFile(stateDir);
    if (alias !== null && !file.swarms.some((entry) => entry.alias === alias)) {
      throw new HostError(`Unknown Hub Swarm alias "${alias}".`);
    }
    file.defaultAlias = alias;
    await writeStoreFile(stateDir, file);
  });
}
