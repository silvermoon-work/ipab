import { canonicalService } from "./pointer/protocol.js";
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

export const swarmRootType: BundleType = {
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
export interface SwarmRootState {
  configUrl: string;
  appPath: string;
  bindingPath: string;
  skillPath: string;
  templatePath: string;
}

export interface ResolvedSwarmRootPaths {
  appPath: string;
  bindingPath: string;
  registryPath: string;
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

export function swarmStateConfigUrl(value: unknown): string {
  if (typeof value !== "string")
    throw new Error("Swarm State requires a canonical Config URL.");
  const url = new URL(value);
  canonicalService(url.origin);
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/v1\/[a-f0-9]{16}\/[a-f0-9]{16}$/u.test(url.pathname) ||
    value !== `${url.origin}${url.pathname}`
  )
    throw new Error("Swarm State requires a canonical Config URL.");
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
    "appPath,bindingPath,configUrl,skillPath,templatePath"
  )
    throw new Error("Invalid Swarm root entry.");
  return {
    configUrl: swarmStateConfigUrl(data.configUrl),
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
    registryPath: state.bindingPath,
    skillPath: state.skillPath,
    templatePath: state.templatePath,
  };
}
