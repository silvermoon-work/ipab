import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { CID } from "multiformats/cid";
import { readContentConfiguration } from "@ipab/ipfs-store/node";
import type { StoreConfiguration } from "@ipab/ipfs-store";
import { HostError, object, syntax } from "./host-error.js";

export type ConfigKey =
  | "console.cid"
  | "daemon.uiPort"
  | "embed.maxPerParent"
  | "swarm.default"
  | "swarm.cacheTtl"
  | "swarm.syncInterval"
  | "swarm.forceRefresh"
  | "store.gateway"
  | "history.enabled"
  | "history.limit"
  | "output.retention"
  | "bundle.outputDir";
export type ConfigValue = string | boolean | number | null;
export type Source = "flag" | "env" | "user" | "default";
export interface GlobalOptions {
  swarm?: string;
  stateDir?: string;
  storeDataDir?: string;
  json: boolean;
}
export interface ConfigItem {
  key: ConfigKey | "state-dir";
  value: ConfigValue;
  source: Source;
}
export const LOCAL_SWARM_ALIAS = "local";
export const LOCAL_SWARM_URL =
  "https://example.invalid/v1/0000000000000000/0000000000000000";

export function isLocalSwarm(value: string): boolean {
  return value === LOCAL_SWARM_URL;
}

export function isReservedLocalHost(value: string): boolean {
  try {
    const host = new URL(value).hostname.toLowerCase();
    return host === "invalid" || host.endsWith(".invalid");
  } catch {
    return false;
  }
}

export const defaults: Record<ConfigKey, ConfigValue> = {
  "console.cid": null,
  "daemon.uiPort": 0,
  "embed.maxPerParent": 4,
  "swarm.default": LOCAL_SWARM_URL,
  "swarm.cacheTtl": 300,
  "swarm.syncInterval": 60,
  "swarm.forceRefresh": false,
  "store.gateway": null,
  "history.enabled": true,
  "history.limit": 20,
  "output.retention": "history",
  "bundle.outputDir": "dist",
};
const environments: Partial<Record<ConfigKey, string>> = {
  "console.cid": "IPAB_CONSOLE_CID",
  "daemon.uiPort": "IPAB_DAEMON_UI_PORT",
  "embed.maxPerParent": "IPAB_EMBED_MAX_PER_PARENT",
  "swarm.cacheTtl": "IPAB_SWARM_CACHE_TTL",
  "swarm.syncInterval": "IPAB_SWARM_SYNC_INTERVAL",
  "swarm.forceRefresh": "IPAB_SWARM_FORCE_REFRESH",
  "store.gateway": "IPAB_STORE_GATEWAY",
  "history.enabled": "IPAB_HISTORY_ENABLED",
  "history.limit": "IPAB_HISTORY_LIMIT",
  "output.retention": "IPAB_OUTPUT_RETENTION",
  "bundle.outputDir": "IPAB_BUNDLE_OUTPUT_DIR",
};

export function configKey(key: string): ConfigKey {
  if (!Object.hasOwn(defaults, key))
    syntax(`Unknown configuration key "${key}".`);
  return key as ConfigKey;
}

export function publicUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    syntax(
      "Store URL must be an HTTP(S) URL without credentials, query or fragment.",
    );
  }
  if (
    !["http:", "https:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    syntax(
      "Store URL must be an HTTP(S) URL without credentials, query or fragment.",
    );
  return url.toString();
}

function canonicalOrigin(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    syntax("Origin must be a canonical HTTPS origin (HTTP loopback allowed).");
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    url.pathname !== "/" ||
    (url.protocol !== "https:" &&
      !(
        url.protocol === "http:" &&
        ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname)
      )) ||
    value !== url.origin
  )
    syntax("Origin must be a canonical HTTPS origin (HTTP loopback allowed).");
  return url.origin;
}

export function visibleConfig(item: ConfigItem): ConfigItem {
  return item;
}

export function parseValue(
  key: ConfigKey,
  value: unknown,
  text = false,
): ConfigValue {
  if (text && typeof value === "string") {
    if (key === "daemon.uiPort" && value === "default") return defaults[key];
    if (key === "embed.maxPerParent") {
      if (value === "default") return defaults[key];
      if (value === "unlimited") return 0;
      if (/^(0|[1-9]\d*)$/.test(value)) {
        const parsed = Number(value);
        if (Number.isSafeInteger(parsed)) return parsed;
      }
    }
    if (key.startsWith("swarm.") && value === "default")
      return key === "swarm.default" ||
        key === "swarm.cacheTtl" ||
        key === "swarm.syncInterval" ||
        key === "swarm.forceRefresh"
        ? defaults[key]
        : null;
    if (key === "history.enabled" || key === "swarm.forceRefresh") {
      if (value === "true") return true;
      if (value === "false") return false;
    }
    if (key === "history.limit" && /^[1-9]\d*$/.test(value))
      value = Number(value);
    if (
      (key === "daemon.uiPort" ||
        key === "swarm.cacheTtl" ||
        key === "swarm.syncInterval") &&
      typeof value === "string" &&
      /^(0|[1-9]\d*)$/.test(value)
    )
      value = Number(value);
    if (key === "store.gateway" && value === "default") return null;
    if (
      key === "console.cid" &&
      typeof value === "string" &&
      (value === "default" || value.trim() === "")
    )
      return null;
  }
  if (key === "console.cid") {
    if (value === null) return null;
    if (typeof value === "string") {
      const trimmed = value.trim();
      if (!trimmed) return null;
      try {
        return CID.parse(trimmed).toV1().toString();
      } catch {
        syntax("console.cid requires a valid CID or default.");
      }
    }
    syntax("console.cid requires a valid CID or default.");
  }
  if (key === "daemon.uiPort") {
    if (
      typeof value === "number" &&
      Number.isSafeInteger(value) &&
      value >= 0 &&
      value <= 65535
    )
      return value;
    syntax(
      "daemon.uiPort requires an integer port from 0 to 65535 (0 for automatic).",
    );
  }
  if (key === "embed.maxPerParent") {
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0)
      return value;
    syntax(
      "embed.maxPerParent requires a non-negative safe integer (0 or unlimited to disable limit, or default).",
    );
  }
  if (key === "swarm.cacheTtl" || key === "swarm.syncInterval") {
    const minimum = key === "swarm.syncInterval" ? 1 : 0;
    if (
      Number.isSafeInteger(value) &&
      typeof value === "number" &&
      value >= minimum &&
      value <= 86400
    )
      return value;
    syntax(
      `${key} requires an integer number of seconds from ${minimum} to 86400.`,
    );
  }
  if (key === "swarm.forceRefresh") {
    if (typeof value === "boolean") return value;
    syntax(`${key} requires true or false.`);
  }
  if (key.startsWith("swarm.") && value === null) return null;
  if (key === "swarm.default" && typeof value === "string") {
    return swarmDefaultValue(value);
  }
  if (key === "store.gateway" && value === null) return null;
  if (
    key === "bundle.outputDir" &&
    typeof value === "string" &&
    value.trim() &&
    !value.includes("\0")
  )
    return value;
  if (key === "store.gateway" && typeof value === "string")
    return publicUrl(value);
  if (key === "history.enabled" && typeof value === "boolean") return value;
  if (
    key === "history.limit" &&
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value > 0
  )
    return value;
  if (key === "output.retention" && (value === "history" || value === "none"))
    return value;
  syntax(
    `Invalid value for ${key}; expected ${
      key === "history.enabled"
        ? "true or false"
        : key === "history.limit"
          ? "a positive safe integer"
          : key === "output.retention"
            ? "history or none"
            : key === "bundle.outputDir"
              ? "a nonempty directory path"
              : "a public HTTP(S) URL or default"
    }.`,
  );
}

export function rejectLegacySwarmCid(value: string): void {
  try {
    CID.parse(value);
  } catch {
    return;
  }
  throw new HostError(
    "The old Swarm CID protocol is unsupported. Ask the Owner for the Swarm configuration URL.",
  );
}

export function swarmUrl(value: string): string {
  try {
    const url = new URL(value);
    canonicalOrigin(url.origin);
    if (
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      url.toString() !== value ||
      !/^\/v1\/[a-f0-9]{16}\/[a-f0-9]{16}$/.test(url.pathname)
    )
      throw new Error();
    return value;
  } catch {
    rejectLegacySwarmCid(value);
    return syntax(
      "Swarm requires an exact /v1/{scope}/{variable} configuration URL (HTTPS or HTTP loopback), with two 16-character lowercase hex IDs and no credentials, query or fragment.",
    );
  }
}

export function swarmDefaultValue(value: string): string {
  try {
    return swarmUrl(value);
  } catch {
    // Allow Remote Hub URLs (HTTPS or HTTP loopback, without credentials/query/fragment).
  }
  try {
    const url = new URL(value);
    canonicalOrigin(url.origin);
    if (url.username || url.password || url.search || url.hash) {
      throw new Error();
    }
    const trimmedPath = url.pathname.replace(/\/+$/, "");
    return `${url.origin}${trimmedPath}`;
  } catch {
    rejectLegacySwarmCid(value);
    return syntax(
      "Swarm requires a valid Hub URL (HTTPS or HTTP loopback) or built-in local Swarm URL.",
    );
  }
}
export function validateUserConfig(
  value: unknown,
): Partial<Record<ConfigKey, ConfigValue>> {
  const record = object(value, "user configuration");
  const result: Partial<Record<ConfigKey, ConfigValue>> = {};
  try {
    for (const [key, entry] of Object.entries(record)) {
      if (key === "pointers" || key.startsWith("pointers.")) continue;
      result[configKey(key)] = parseValue(configKey(key), entry);
    }
  } catch {
    throw new HostError(
      "Malformed user configuration; inspect the state database configuration.",
    );
  }
  return result;
}

function resolveHome(env: NodeJS.ProcessEnv): string {
  const value = env.HOME || env.USERPROFILE;
  return value ? resolve(value) : homedir();
}

export function stateLocation(
  flags: GlobalOptions,
  env: NodeJS.ProcessEnv = process.env,
): { path: string; source: Source } {
  const value = flags.stateDir ?? env.IPAB_STATE_DIR;
  if (value !== undefined && !value.trim())
    syntax("State directory must be nonempty.");
  return {
    path: resolve(
      value ??
        (process.platform === "win32"
          ? join(
              env.LOCALAPPDATA ?? join(resolveHome(env), "AppData", "Local"),
              "ipab",
            )
          : join(
              env.XDG_DATA_HOME ?? join(resolveHome(env), ".local", "share"),
              "ipab",
            )),
    ),
    source:
      flags.stateDir !== undefined
        ? "flag"
        : env.IPAB_STATE_DIR !== undefined
          ? "env"
          : "default",
  };
}

export function effectiveConfig(
  user: Partial<Record<ConfigKey, ConfigValue>>,
  flags: GlobalOptions,
  env: NodeJS.ProcessEnv = process.env,
  resolveSwarm?: (reference: string) => string,
): ConfigItem[] {
  if (env.IPAB_STORE_RPC !== undefined)
    syntax(
      "IPAB_STORE_RPC is no longer supported. Remove it and use IPAB_STORE_GATEWAY with an HTTP gateway URL.",
    );
  const result = (Object.keys(defaults) as ConfigKey[]).map(
    (key): ConfigItem => {
      const environment = environments[key];
      const variable = environment === undefined ? undefined : env[environment];
      const flag = key === "swarm.default" ? flags.swarm : undefined;
      // Invalid lower layers are not hidden by a higher-priority override.
      const parse = (value: string) =>
        parseValue(
          key,
          key === "swarm.default" && value !== "default" && resolveSwarm
            ? resolveSwarm(value)
            : value,
          true,
        );
      const environmental =
        variable === undefined ? undefined : parse(variable);
      return {
        key,
        value:
          flag !== undefined
            ? parse(flag)
            : variable !== undefined
              ? environmental!
              : Object.hasOwn(user, key)
                ? user[key]!
                : defaults[key],
        source:
          flag !== undefined
            ? "flag"
            : variable !== undefined
              ? "env"
              : Object.hasOwn(user, key)
                ? "user"
                : "default",
      };
    },
  );
  const location = stateLocation(flags, env);
  result.push({
    key: "state-dir",
    value: location.path,
    source: location.source,
  });
  return result;
}

export function storeDataDirOverride(
  flags?: Pick<GlobalOptions, "storeDataDir">,
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const fromFlag = flags?.storeDataDir?.trim();
  if (fromFlag) return resolve(fromFlag);
  const fromEnv = env.IPAB_STORE_DIR?.trim();
  if (fromEnv) return resolve(fromEnv);
  return undefined;
}

export async function storeConfiguration(
  gateway: ConfigValue,
  env: NodeJS.ProcessEnv = process.env,
  storeDataDir?: string,
): Promise<StoreConfiguration> {
  const dataDir = storeDataDirOverride(
    storeDataDir !== undefined ? { storeDataDir } : undefined,
    env,
  );
  const config = await readContentConfiguration(
    {
      ...(gateway === null ? {} : { gateway: publicUrl(String(gateway)) }),
      ...(dataDir !== undefined ? { dataDir } : {}),
    },
    undefined,
    env,
  );
  const urls = config.gateway
    ? typeof config.gateway === "string"
      ? [config.gateway]
      : config.gateway
    : [];
  for (const url of urls) publicUrl(url);
  return config;
}
