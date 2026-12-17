import type { BundleType } from "./types.js";

const artifactCidField = {
  type: "string",
  minLength: 1,
  maxLength: 128,
} as const;
export const artifactType: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    additionalProperties: false,
    required: ["value", "timestamp"],
    properties: {
      value: artifactCidField,
      previous: artifactCidField,
      timestamp: { type: "string", format: "date-time" },
    },
  },
};
export interface Artifact {
  value: string;
  previous?: string;
  timestamp: string;
}

export const DEFAULT_SWARM_APP_PATH = "ipab/apps";
export const DEFAULT_SWARM_BINDING_PATH = "ipab/bindings";
export const DEFAULT_SWARM_SKILL_PATH = "ipab/skills";
export const DEFAULT_SWARM_TEMPLATE_PATH = "ipab/templates";

export const SWARM_ROOT_SCHEMA_CID =
  "bafyreihd4lxk7anypxy4urtkc3qa2pplxud3bhd3bto5q3aarjw6lswo7y";

export const swarmRootType: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: ["appPath", "bindingPath", "skillPath", "templatePath"],
    properties: {
      appPath: { type: "string", minLength: 1, maxLength: 196 },
      bindingPath: { type: "string", minLength: 1, maxLength: 196 },
      skillPath: { type: "string", minLength: 1, maxLength: 196 },
      templatePath: { type: "string", minLength: 1, maxLength: 196 },
    },
    additionalProperties: false,
  },
};
export interface SwarmRootState {
  appPath: string;
  bindingPath: string;
  skillPath: string;
  templatePath: string;
}

export interface ResolvedSwarmRootPaths {
  appPath: string;
  bindingPath: string;
  skillPath: string;
  templatePath: string;
}

export function swarmStatePath(value: unknown, limit = 256): string {
  if (
    typeof value !== "string" ||
    !value ||
    value.length > limit ||
    /[\\%:*?"<>|]/u.test(value) ||
    [...value].some(
      (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
    ) ||
    value
      .split("/")
      .some(
        (part) => !part || part === "." || part === ".." || /[. ]$/u.test(part),
      )
  )
    throw new Error("Swarm State requires safe current-Swarm Name paths.");
  return value;
}

function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Invalid Swarm State object.");
  return value as Record<string, unknown>;
}

export function parseSwarmRootState(value: unknown): SwarmRootState {
  const data = record(value);
  if (
    Object.keys(data).sort().join() !==
    "appPath,bindingPath,skillPath,templatePath"
  )
    throw new Error("Invalid Swarm root entry.");
  return {
    appPath: swarmStatePath(data.appPath, 196),
    bindingPath: swarmStatePath(data.bindingPath, 196),
    skillPath: swarmStatePath(data.skillPath, 196),
    templatePath: swarmStatePath(data.templatePath, 196),
  };
}

export function resolveSwarmRootPaths(
  state: SwarmRootState,
): ResolvedSwarmRootPaths {
  return {
    appPath: state.appPath,
    bindingPath: state.bindingPath,
    skillPath: state.skillPath,
    templatePath: state.templatePath,
  };
}
