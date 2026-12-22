import { encodeSchema, type BundleType } from "@ipab/bundle";
import { LOCAL_SWARM_URL } from "./config.js";
import { HostError, object } from "./errors.js";
import { relativePath } from "./space-path.js";
import {
  DEFAULT_SWARM_APP_PATH,
  SWARM_ROOT_SCHEMA_CID,
  parseSwarmRootState,
  type SwarmRootState,
} from "@ipab/bundle/swarm-state";
export {
  DEFAULT_SWARM_APP_PATH,
  DEFAULT_SWARM_BINDING_PATH,
  DEFAULT_SWARM_SKILL_PATH,
  DEFAULT_SWARM_TEMPLATE_PATH,
  SWARM_ROOT_SCHEMA_CID,
  getSwarmRootSchema,
  swarmRootType,
  parseSwarmRootState,
  resolveSwarmRootPaths,
  type SwarmRootState,
  type ResolvedSwarmRootPaths,
} from "@ipab/bundle/swarm-state";

export const LEGACY_01X_SWARM_ROOT_SCHEMA_CID =
  "bafyreielwawavn7vvtydljlsaxgjgcov2vtyzb6hcoagaflv4icpyw5qiq";

export const legacy01xSwarmRootType: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: [
      "configUrl",
      "appPath",
      "bindingPath",
      "skillPath",
      "templatePath",
    ],
    properties: {
      configUrl: { type: "string", minLength: 1 },
      appPath: { type: "string", minLength: 1, maxLength: 196 },
      bindingPath: { type: "string", minLength: 1, maxLength: 196 },
      skillPath: { type: "string", minLength: 1, maxLength: 196 },
      templatePath: { type: "string", minLength: 1, maxLength: 196 },
    },
    additionalProperties: false,
  },
};

export const legacySwarmMetaType: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: ["templatePath", "registryPath"],
    properties: {
      templatePath: { type: "string", minLength: 1, maxLength: 196 },
      registryPath: { type: "string", minLength: 1, maxLength: 196 },
    },
    additionalProperties: false,
  },
};
export const swarmMetaType: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["templatePath", "registryPath", "skillPath"],
    properties: {
      templatePath: { type: "string", minLength: 1, maxLength: 196 },
      registryPath: { type: "string", minLength: 1, maxLength: 196 },
      skillPath: { type: "string", minLength: 1, maxLength: 196 },
    },
  },
};
export const swarmMetaSchema = await encodeSchema(swarmMetaType);
export const legacySwarmMetaSchema = await encodeSchema(legacySwarmMetaType);
export interface SwarmMeta {
  appPath: string;
  bindingPath: string;
  /** Compatibility alias; always equal to bindingPath. */
  registryPath: string;
  templatePath: string;
  skillPath?: string;
}
export function isSwarmRootSchema(cid: string): boolean {
  return (
    cid === SWARM_ROOT_SCHEMA_CID || cid === LEGACY_01X_SWARM_ROOT_SCHEMA_CID
  );
}

export function parseLocalSwarmRootState(
  schemaCid: string,
  value: unknown,
): SwarmRootState {
  if (schemaCid === SWARM_ROOT_SCHEMA_CID) {
    return parseSwarmRootState(value);
  }
  if (schemaCid === LEGACY_01X_SWARM_ROOT_SCHEMA_CID) {
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      Object.hasOwn(value, "configUrl")
    ) {
      const { configUrl, ...rest } = value as Record<string, unknown>;
      if (configUrl === LOCAL_SWARM_URL) {
        return parseSwarmRootState(rest);
      }
    }
    throw new HostError(
      "Legacy 0.1.x local Swarm root requires the exact local placeholder configUrl.",
    );
  }
  throw new HostError(
    "Swarm UnixFS root does not match the exact Swarm root schema.",
  );
}
const allowedMetaKeys = new Set([
  "appPath",
  "bindingPath",
  "registryPath",
  "templatePath",
  "skillPath",
]);
export function parseSwarmMeta(value: unknown): SwarmMeta {
  const data = object(value, "Swarm Meta");
  const keys = Object.keys(data);
  if (
    keys.some((key) => !allowedMetaKeys.has(key)) ||
    typeof data.templatePath !== "string" ||
    ("appPath" in data && typeof data.appPath !== "string") ||
    ("bindingPath" in data && typeof data.bindingPath !== "string") ||
    ("registryPath" in data && typeof data.registryPath !== "string") ||
    ("skillPath" in data && typeof data.skillPath !== "string")
  )
    throw new HostError(
      "Swarm Meta requires templatePath, bindingPath/registryPath, and optional appPath and skillPath.",
    );
  const bindingPath =
    typeof data.bindingPath === "string"
      ? data.bindingPath
      : typeof data.registryPath === "string"
        ? data.registryPath
        : undefined;
  if (bindingPath === undefined)
    throw new HostError("Swarm Meta requires bindingPath or registryPath.");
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
  for (const path of [
    appPath,
    bindingPath,
    data.templatePath,
    ...(typeof data.skillPath === "string" ? [data.skillPath] : []),
  ]) {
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
    templatePath: data.templatePath,
    ...(typeof data.skillPath === "string"
      ? { skillPath: data.skillPath }
      : {}),
  };
}
