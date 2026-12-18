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
  | "session.maxManaged"
  | "session.idleTimeoutMs"
  | "session.viewportIdleTtlMs"
  | "session.memoryLimitMb"
  | "session.memoryPressureHighPercent"
  | "session.memoryPressureLowPercent"
  | "session.memorySampleIntervalMs"
  | "session.reclaimNegotiationTimeoutMs"
  | "session.reclaimExitGraceMs"
  | "session.retentionDefaultTtlSeconds"
  | "session.retentionMaxTtlSeconds"
  | "session.reclaimRetainedOnCritical"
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
export interface SessionPolicyConfig {
  readonly maxManaged: number;
  readonly idleTimeoutMs: number;
  readonly viewportIdleTtlMs: number;
  readonly memoryLimitMb: number | null;
  readonly memoryPressureHighPercent: number | null;
  readonly memoryPressureLowPercent: number;
  readonly memorySampleIntervalMs: number;
  readonly reclaimNegotiationTimeoutMs: number;
  readonly reclaimExitGraceMs: number;
  readonly retentionDefaultTtlSeconds: number;
  readonly retentionMaxTtlSeconds: number;
  readonly reclaimRetainedOnCritical: boolean;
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
  "session.maxManaged": 8,
  "session.idleTimeoutMs": 600000,
  "session.viewportIdleTtlMs": 300000,
  "session.memoryLimitMb": null,
  "session.memoryPressureHighPercent": null,
  "session.memoryPressureLowPercent": 80,
  "session.memorySampleIntervalMs": 30000,
  "session.reclaimNegotiationTimeoutMs": 3000,
  "session.reclaimExitGraceMs": 2000,
  "session.retentionDefaultTtlSeconds": 1800,
  "session.retentionMaxTtlSeconds": 86400,
  "session.reclaimRetainedOnCritical": false,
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
  "session.maxManaged": "IPAB_MAX_MANAGED_SESSIONS",
  "session.idleTimeoutMs": "IPAB_SESSION_IDLE_TIMEOUT_MS",
  "session.viewportIdleTtlMs": "IPAB_SESSION_VIEWPORT_IDLE_TTL_MS",
  "session.memoryLimitMb": "IPAB_SESSION_MEMORY_LIMIT_MB",
  "session.memoryPressureHighPercent":
    "IPAB_SESSION_MEMORY_PRESSURE_HIGH_PERCENT",
  "session.memoryPressureLowPercent":
    "IPAB_SESSION_MEMORY_PRESSURE_LOW_PERCENT",
  "session.memorySampleIntervalMs": "IPAB_SESSION_MEMORY_SAMPLE_INTERVAL_MS",
  "session.reclaimNegotiationTimeoutMs":
    "IPAB_SESSION_RECLAIM_NEGOTIATION_TIMEOUT_MS",
  "session.reclaimExitGraceMs": "IPAB_SESSION_RECLAIM_EXIT_GRACE_MS",
  "session.retentionDefaultTtlSeconds":
    "IPAB_SESSION_RETENTION_DEFAULT_TTL_SECONDS",
  "session.retentionMaxTtlSeconds": "IPAB_SESSION_RETENTION_MAX_TTL_SECONDS",
  "session.reclaimRetainedOnCritical":
    "IPAB_SESSION_RECLAIM_RETAINED_ON_CRITICAL",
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

type SessionConfigKey = Extract<ConfigKey, `session.${string}`>;

function isSessionConfigKey(key: ConfigKey): key is SessionConfigKey {
  return key.startsWith("session.");
}

function parseSessionConfigValue(
  key: SessionConfigKey,
  value: unknown,
  text: boolean,
): ConfigValue {
  let normalized: unknown = value;
  if (text && typeof normalized === "string") {
    if (normalized === "default") return defaults[key];
    if (
      (key === "session.memoryLimitMb" ||
        key === "session.memoryPressureHighPercent") &&
      normalized === "null"
    ) {
      return null;
    }
    if (key === "session.reclaimRetainedOnCritical") {
      if (normalized === "true") return true;
      if (normalized === "false") return false;
    } else if (/^(0|[1-9]\d*)$/.test(normalized)) {
      normalized = Number(normalized);
    }
  }

  switch (key) {
    case "session.maxManaged":
      if (
        typeof normalized === "number" &&
        Number.isSafeInteger(normalized) &&
        normalized >= 1
      ) {
        return normalized;
      }
      return syntax(
        "session.maxManaged requires a positive safe integer (>= 1) or default.",
      );
    case "session.idleTimeoutMs":
    case "session.viewportIdleTtlMs":
      if (
        typeof normalized === "number" &&
        Number.isSafeInteger(normalized) &&
        normalized >= 0
      ) {
        return normalized;
      }
      return syntax(
        `${key} requires a non-negative safe integer (>= 0) or default.`,
      );
    case "session.memoryLimitMb":
      if (
        normalized === null ||
        (typeof normalized === "number" &&
          Number.isSafeInteger(normalized) &&
          normalized >= 1)
      ) {
        return normalized;
      }
      return syntax(
        "session.memoryLimitMb requires a positive safe integer (MB), null, or default.",
      );
    case "session.memoryPressureHighPercent":
      if (
        normalized === null ||
        (typeof normalized === "number" &&
          Number.isSafeInteger(normalized) &&
          normalized >= 50 &&
          normalized <= 99)
      ) {
        return normalized;
      }
      return syntax(
        "session.memoryPressureHighPercent requires an integer from 50 to 99, null, or default.",
      );
    case "session.memoryPressureLowPercent":
      if (
        typeof normalized === "number" &&
        Number.isSafeInteger(normalized) &&
        normalized >= 40 &&
        normalized <= 98
      ) {
        return normalized;
      }
      return syntax(
        "session.memoryPressureLowPercent requires an integer from 40 to 98 or default.",
      );
    case "session.memorySampleIntervalMs":
      if (
        typeof normalized === "number" &&
        Number.isSafeInteger(normalized) &&
        (normalized === 0 || (normalized >= 5000 && normalized <= 300000))
      ) {
        return normalized;
      }
      return syntax(
        "session.memorySampleIntervalMs requires 0 or an integer from 5000 to 300000.",
      );
    case "session.reclaimNegotiationTimeoutMs":
    case "session.reclaimExitGraceMs":
      if (
        typeof normalized === "number" &&
        Number.isSafeInteger(normalized) &&
        normalized >= 500 &&
        normalized <= 30000
      ) {
        return normalized;
      }
      return syntax(`${key} requires an integer from 500 to 30000.`);
    case "session.retentionDefaultTtlSeconds":
      if (
        typeof normalized === "number" &&
        Number.isSafeInteger(normalized) &&
        normalized >= 1 &&
        normalized <= 86400
      ) {
        return normalized;
      }
      return syntax(
        "session.retentionDefaultTtlSeconds requires an integer from 1 to 86400.",
      );
    case "session.retentionMaxTtlSeconds":
      if (
        typeof normalized === "number" &&
        Number.isSafeInteger(normalized) &&
        normalized >= 60 &&
        normalized <= 604800
      ) {
        return normalized;
      }
      return syntax(
        "session.retentionMaxTtlSeconds requires an integer from 60 to 604800.",
      );
    case "session.reclaimRetainedOnCritical":
      if (typeof normalized === "boolean") return normalized;
      return syntax(
        "session.reclaimRetainedOnCritical requires true or false.",
      );
  }
}

export function resolveSessionPolicyConfig(
  items: readonly ConfigItem[],
  onWarning?: (message: string) => void,
): SessionPolicyConfig {
  const byKey = new Map<ConfigKey | "state-dir", ConfigValue>();
  for (const item of items) byKey.set(item.key, item.value);
  const get = <T extends ConfigValue>(key: ConfigKey): T =>
    (byKey.has(key) ? byKey.get(key) : defaults[key]) as T;

  const memoryPressureHighPercent = get<number | null>(
    "session.memoryPressureHighPercent",
  );
  let memoryPressureLowPercent = get<number>(
    "session.memoryPressureLowPercent",
  );
  if (
    memoryPressureHighPercent !== null &&
    memoryPressureLowPercent >= memoryPressureHighPercent
  ) {
    const clamped = Math.max(40, memoryPressureHighPercent - 5);
    onWarning?.(
      `session.memoryPressureLowPercent (${memoryPressureLowPercent}) must be less than session.memoryPressureHighPercent (${memoryPressureHighPercent}); clamped to ${clamped}.`,
    );
    memoryPressureLowPercent = clamped;
  }

  let retentionDefaultTtlSeconds = get<number>(
    "session.retentionDefaultTtlSeconds",
  );
  const retentionMaxTtlSeconds = get<number>("session.retentionMaxTtlSeconds");
  if (retentionDefaultTtlSeconds > retentionMaxTtlSeconds) {
    onWarning?.(
      `session.retentionDefaultTtlSeconds (${retentionDefaultTtlSeconds}) exceeds session.retentionMaxTtlSeconds (${retentionMaxTtlSeconds}); clamped to ${retentionMaxTtlSeconds}.`,
    );
    retentionDefaultTtlSeconds = retentionMaxTtlSeconds;
  }

  return {
    maxManaged: get<number>("session.maxManaged"),
    idleTimeoutMs: get<number>("session.idleTimeoutMs"),
    viewportIdleTtlMs: get<number>("session.viewportIdleTtlMs"),
    memoryLimitMb: get<number | null>("session.memoryLimitMb"),
    memoryPressureHighPercent,
    memoryPressureLowPercent,
    memorySampleIntervalMs: get<number>("session.memorySampleIntervalMs"),
    reclaimNegotiationTimeoutMs: get<number>(
      "session.reclaimNegotiationTimeoutMs",
    ),
    reclaimExitGraceMs: get<number>("session.reclaimExitGraceMs"),
    retentionDefaultTtlSeconds,
    retentionMaxTtlSeconds,
    reclaimRetainedOnCritical: get<boolean>(
      "session.reclaimRetainedOnCritical",
    ),
  };
}

export function parseValue(
  key: ConfigKey,
  value: unknown,
  text = false,
): ConfigValue {
  if (isSessionConfigKey(key)) return parseSessionConfigValue(key, value, text);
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
