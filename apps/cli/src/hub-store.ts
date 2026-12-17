import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { HostError } from "./host-error.js";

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

function normalizeEntry(raw: HubSwarmEntry): HubSwarmEntry {
  const alias = raw.alias.trim();
  if (!alias || alias.length > 64 || /[\s/\\]/.test(alias)) {
    throw new HostError(
      `Invalid Hub Swarm alias "${raw.alias}".`,
      2,
      "INVALID_ARGUMENT",
    );
  }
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
  const path = hubSwarmsPath(stateDir);
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${randomUUID()}.tmp`;
  await writeFile(tmp, `${JSON.stringify(data, null, 2)}\n`, "utf8");
  await rename(tmp, path);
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
  const file = await readStoreFile(stateDir);
  const idx = file.swarms.findIndex((item) => item.alias === normalized.alias);
  if (idx >= 0) {
    const prev = file.swarms[idx]!;
    if (prev.owner !== normalized.owner) {
      throw new HostError(
        `Hub Swarm alias "${normalized.alias}" is already bound to a different Owner (${prev.owner}). Remove it first with "ipab swarm remove ${normalized.alias}" or choose a different --alias.`,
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
        `Hub Swarm alias "${normalized.alias}" is already bound to swarmId "${prev.swarmId}" (got "${normalized.swarmId}"). Remove it first with "ipab swarm remove ${normalized.alias}" or choose a different --alias.`,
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
}

export async function removeHubSwarm(
  stateDir: string,
  aliasOrUrl: string,
): Promise<HubSwarmEntry | undefined> {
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
  const file = await readStoreFile(stateDir);
  if (alias !== null && !file.swarms.some((entry) => entry.alias === alias)) {
    throw new HostError(`Unknown Hub Swarm alias "${alias}".`);
  }
  file.defaultAlias = alias;
  await writeStoreFile(stateDir, file);
}
