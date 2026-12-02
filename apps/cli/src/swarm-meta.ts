import { encodeSchema, type BundleType } from "@ipab/bundle";
import { HostError, object } from "./errors.js";
import { relativePath } from "./space.js";
import {
  swarmRootSchema,
  swarmStateSchema,
  previousSwarmStateSchema,
  legacySwarmStateSchema,
} from "@ipab/bundle/swarm-state";
export {
  swarmRootType,
  swarmRootSchema,
  parseSwarmRootState,
  type SwarmRootState,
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
  templatePath: string;
  registryPath: string;
  skillPath?: string;
}
export function isSwarmStateSchema(cid: string): boolean {
  return (
    cid === swarmStateSchema.cid.toString() ||
    cid === previousSwarmStateSchema.cid.toString() ||
    cid === legacySwarmStateSchema.cid.toString()
  );
}
export function isSwarmRootSchema(cid: string): boolean {
  return cid === swarmRootSchema.cid.toString();
}
export function parseSwarmMeta(value: unknown): SwarmMeta {
  const data = object(value, "Swarm Meta");
  if (
    ![
      "registryPath,templatePath",
      "registryPath,skillPath,templatePath",
    ].includes(Object.keys(data).sort().join()) ||
    typeof data.templatePath !== "string" ||
    typeof data.registryPath !== "string" ||
    ("skillPath" in data && typeof data.skillPath !== "string")
  )
    throw new HostError(
      "Swarm Meta requires templatePath, registryPath and (for the new exact type) skillPath.",
    );
  for (const path of [
    data.templatePath,
    data.registryPath,
    ...(typeof data.skillPath === "string" ? [data.skillPath] : []),
  ]) {
    relativePath(path);
    if (path.length > 196 || path.includes(":"))
      throw new HostError(
        "Swarm Meta paths must be current-Swarm ordinary Name prefixes of at most 196 characters, not URIs.",
      );
  }
  return {
    templatePath: data.templatePath,
    registryPath: data.registryPath,
    ...(typeof data.skillPath === "string"
      ? { skillPath: data.skillPath }
      : {}),
  };
}
