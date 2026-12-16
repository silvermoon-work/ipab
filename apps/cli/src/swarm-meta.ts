import { encodeSchema, type BundleType } from "@ipab/bundle";
import { HostError, object } from "./errors.js";
import { relativePath } from "./space.js";
import {
  DEFAULT_SWARM_APP_PATH,
  legacyV7SwarmRootSchema,
  swarmRootSchema,
  swarmStateSchema,
  previousSwarmStateSchema,
  legacySwarmStateSchema,
} from "@ipab/bundle/swarm-state";
export {
  DEFAULT_SWARM_APP_PATH,
  DEFAULT_SWARM_BINDING_PATH,
  DEFAULT_SWARM_SKILL_PATH,
  DEFAULT_SWARM_TEMPLATE_PATH,
  swarmRootType,
  swarmRootSchema,
  legacyV7SwarmRootType,
  legacyV7SwarmRootSchema,
  parseSwarmRootState,
  resolveSwarmRootPaths,
  type SwarmRootState,
  type SwarmRootStateV8,
  type LegacyV7SwarmRootState,
  type ResolvedSwarmRootPaths,
  swarmStateType,
  swarmStateSchema,
  previousSwarmStateType,
  previousSwarmStateSchema,
  legacySwarmStateType,
  legacySwarmStateSchema,
  parseSwarmState,
} from "@ipab/bundle/swarm-state";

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
  rootVersion?: 7 | 8;
}
export function isSwarmStateSchema(cid: string): boolean {
  return (
    cid === swarmStateSchema.cid.toString() ||
    cid === previousSwarmStateSchema.cid.toString() ||
    cid === legacySwarmStateSchema.cid.toString()
  );
}
export function isSwarmRootSchema(cid: string): boolean {
  return (
    cid === swarmRootSchema.cid.toString() ||
    cid === legacyV7SwarmRootSchema.cid.toString()
  );
}
const allowedMetaKeys = new Set([
  "appPath",
  "bindingPath",
  "registryPath",
  "templatePath",
  "skillPath",
  "rootVersion",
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
    ("skillPath" in data && typeof data.skillPath !== "string") ||
    ("rootVersion" in data && data.rootVersion !== 7 && data.rootVersion !== 8)
  )
    throw new HostError(
      "Swarm Meta requires templatePath, bindingPath/registryPath, and optional appPath, skillPath, and rootVersion.",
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
    ...(data.rootVersion === 7 || data.rootVersion === 8
      ? { rootVersion: data.rootVersion }
      : {}),
  };
}
