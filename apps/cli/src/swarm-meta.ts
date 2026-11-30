import { encodeSchema, type BundleType } from "@ipab/bundle";
import { HostError, object } from "./errors.js";
import { relativePath } from "./space.js";

export const swarmMetaType: BundleType = {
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
export const swarmMetaSchema = await encodeSchema(swarmMetaType);
export interface SwarmMeta {
  templatePath: string;
  registryPath: string;
}
export const swarmStateType: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: ["v", "templatePath", "registryPath", "names"],
    properties: {
      v: { const: 5 },
      templatePath: { type: "string", minLength: 1, maxLength: 196 },
      registryPath: { type: "string", minLength: 1, maxLength: 196 },
      names: {
        type: "object",
        additionalProperties: { type: "string" },
      },
    },
    additionalProperties: false,
  },
};
export const swarmStateSchema = await encodeSchema(swarmStateType);
export function parseSwarmMeta(value: unknown): SwarmMeta {
  const data = object(value, "Swarm Meta");
  if (
    Object.keys(data).sort().join() !== "registryPath,templatePath" ||
    typeof data.templatePath !== "string" ||
    typeof data.registryPath !== "string"
  )
    throw new HostError(
      "Swarm Meta requires only templatePath and registryPath.",
    );
  for (const path of [data.templatePath, data.registryPath]) {
    relativePath(path);
    if (path.length > 196 || path.includes(":"))
      throw new HostError(
        "Swarm Meta paths must be current-Swarm ordinary Name prefixes of at most 196 characters, not URIs.",
      );
  }
  return { templatePath: data.templatePath, registryPath: data.registryPath };
}
