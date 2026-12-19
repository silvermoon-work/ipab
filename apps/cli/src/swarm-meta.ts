import { HostError, object } from "./errors.js";
import { relativePath } from "./space-path.js";

export const DEFAULT_SWARM_APP_PATH = "ipab/apps";
export const DEFAULT_SWARM_BINDING_PATH = "ipab/bindings";

export interface SwarmMeta {
  appPath: string;
  bindingPath: string;
  /** Compatibility alias; always equal to bindingPath. */
  registryPath: string;
}

export interface ResolvedSwarmRootPaths {
  appPath: string;
  bindingPath: string;
}

export function defaultSwarmMeta(): SwarmMeta {
  return {
    appPath: DEFAULT_SWARM_APP_PATH,
    bindingPath: DEFAULT_SWARM_BINDING_PATH,
    registryPath: DEFAULT_SWARM_BINDING_PATH,
  };
}

export function defaultSwarmRootPaths(): ResolvedSwarmRootPaths {
  return {
    appPath: DEFAULT_SWARM_APP_PATH,
    bindingPath: DEFAULT_SWARM_BINDING_PATH,
  };
}

const allowedMetaKeys = new Set(["appPath", "bindingPath", "registryPath"]);

export function parseSwarmMeta(value: unknown): SwarmMeta {
  const data = object(value, "Swarm Meta");
  const keys = Object.keys(data);
  if (
    keys.some((key) => !allowedMetaKeys.has(key)) ||
    ("appPath" in data && typeof data.appPath !== "string") ||
    ("bindingPath" in data && typeof data.bindingPath !== "string") ||
    ("registryPath" in data && typeof data.registryPath !== "string")
  )
    throw new HostError(
      "Swarm Meta accepts only appPath and bindingPath/registryPath.",
    );
  const bindingPath =
    typeof data.bindingPath === "string"
      ? data.bindingPath
      : typeof data.registryPath === "string"
        ? data.registryPath
        : DEFAULT_SWARM_BINDING_PATH;
  if (
    typeof data.bindingPath === "string" &&
    typeof data.registryPath === "string" &&
    data.bindingPath !== data.registryPath
  )
    throw new HostError(
      "Swarm Meta bindingPath and registryPath must match when both are provided.",
    );
  const appPath =
    typeof data.appPath === "string" ? data.appPath : DEFAULT_SWARM_APP_PATH;
  for (const path of [appPath, bindingPath]) {
    relativePath(path);
    if (path.length > 196 || path.includes(":"))
      throw new HostError(
        "Swarm Meta paths must be current-Swarm ordinary Name prefixes of at most 196 characters, not URIs.",
      );
  }
  return {
    appPath,
    bindingPath,
    registryPath: bindingPath,
  };
}
