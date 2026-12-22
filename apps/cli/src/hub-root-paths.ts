import {
  parseSwarmRootState,
  resolveSwarmRootPaths,
  type ResolvedSwarmRootPaths,
} from "./swarm-meta.js";

const LEGACY_HUB_01X_CONFIG_URL_RE =
  /^https:\/\/example\.invalid\/v1\/([0-9a-f]{16})\/\1$/u;

export function parseHubRootPaths(value: unknown): ResolvedSwarmRootPaths {
  if (
    value !== null &&
    typeof value === "object" &&
    !Array.isArray(value) &&
    Object.hasOwn(value, "configUrl")
  ) {
    const { configUrl, ...rest } = value as Record<string, unknown>;
    if (
      typeof configUrl === "string" &&
      LEGACY_HUB_01X_CONFIG_URL_RE.test(configUrl)
    ) {
      return resolveSwarmRootPaths(parseSwarmRootState(rest));
    }
  }
  return resolveSwarmRootPaths(parseSwarmRootState(value));
}
