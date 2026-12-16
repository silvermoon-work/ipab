import { CID } from "multiformats/cid";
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

export const legacySwarmStateType: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: ["v", "templatePath", "registryPath", "names"],
    properties: {
      v: { const: 5 },
      templatePath: { type: "string", minLength: 1, maxLength: 196 },
      registryPath: { type: "string", minLength: 1, maxLength: 196 },
      names: { type: "object", additionalProperties: { type: "string" } },
    },
    additionalProperties: false,
  },
};
export const previousSwarmStateType: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: ["v", "templatePath", "registryPath", "skillPath", "names"],
    properties: {
      v: { const: 5 },
      templatePath: { type: "string", minLength: 1, maxLength: 196 },
      registryPath: { type: "string", minLength: 1, maxLength: 196 },
      skillPath: { type: "string", minLength: 1, maxLength: 196 },
      names: { type: "object", additionalProperties: { type: "string" } },
    },
    additionalProperties: false,
  },
};
export const swarmStateType: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: [
      "v",
      "configUrl",
      "templatePath",
      "registryPath",
      "skillPath",
      "names",
    ],
    properties: {
      v: { const: 6 },
      configUrl: { type: "string", minLength: 1 },
      templatePath: { type: "string", minLength: 1, maxLength: 196 },
      registryPath: { type: "string", minLength: 1, maxLength: 196 },
      skillPath: { type: "string", minLength: 1, maxLength: 196 },
      names: { type: "object", additionalProperties: { type: "string" } },
    },
    additionalProperties: false,
  },
};
export const DEFAULT_SWARM_APP_PATH = "ipab/apps";
export const DEFAULT_SWARM_BINDING_PATH = "ipab/bindings";
export const DEFAULT_SWARM_SKILL_PATH = "ipab/skills";
export const DEFAULT_SWARM_TEMPLATE_PATH = "ipab/templates";

export const swarmRootType: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: [
      "v",
      "configUrl",
      "appPath",
      "bindingPath",
      "skillPath",
      "templatePath",
    ],
    properties: {
      v: { const: 8 },
      configUrl: { type: "string", minLength: 1 },
      appPath: { type: "string", minLength: 1, maxLength: 196 },
      bindingPath: { type: "string", minLength: 1, maxLength: 196 },
      skillPath: { type: "string", minLength: 1, maxLength: 196 },
      templatePath: { type: "string", minLength: 1, maxLength: 196 },
    },
    additionalProperties: false,
  },
};
export const legacyV7SwarmRootType: BundleType = {
  contentType: "application/json",
  schema: {
    type: "object",
    required: ["v", "configUrl", "templatePath", "registryPath", "skillPath"],
    properties: {
      v: { const: 7 },
      configUrl: { type: "string", minLength: 1 },
      templatePath: { type: "string", minLength: 1, maxLength: 196 },
      registryPath: { type: "string", minLength: 1, maxLength: 196 },
      skillPath: { type: "string", minLength: 1, maxLength: 196 },
    },
    additionalProperties: false,
  },
};
export interface SwarmState {
  v: 5 | 6;
  configUrl?: string;
  templatePath: string;
  registryPath: string;
  skillPath?: string;
  names: Record<string, string>;
}
export interface SwarmRootStateV8 {
  v: 8;
  configUrl: string;
  appPath: string;
  bindingPath: string;
  skillPath: string;
  templatePath: string;
}
export interface LegacyV7SwarmRootState {
  v: 7;
  configUrl: string;
  templatePath: string;
  registryPath: string;
  skillPath: string;
}
export type SwarmRootState = SwarmRootStateV8 | LegacyV7SwarmRootState;

export interface ResolvedSwarmRootPaths {
  rootVersion: 7 | 8;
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

export function parseSwarmState(value: unknown): SwarmState {
  const data = record(value);
  const expected =
    data.v === 6
      ? "configUrl,names,registryPath,skillPath,templatePath,v"
      : data.v === 5 && Object.hasOwn(data, "skillPath")
        ? "names,registryPath,skillPath,templatePath,v"
        : data.v === 5
          ? "names,registryPath,templatePath,v"
          : "";
  if (Object.keys(data).sort().join() !== expected)
    throw new Error("Invalid Swarm State entry.");
  const names = Object.fromEntries(
    Object.entries(record(data.names)).map(([name, target]) => {
      swarmStatePath(name);
      if (
        typeof target !== "string" ||
        CID.parse(target).toV1().toString() !== target
      )
        throw new Error("State Names require exact canonical CIDs.");
      return [name, target];
    }),
  );
  return {
    v: data.v as 5 | 6,
    ...(data.v === 6 ? { configUrl: swarmStateConfigUrl(data.configUrl) } : {}),
    templatePath: swarmStatePath(data.templatePath, 196),
    registryPath: swarmStatePath(data.registryPath, 196),
    ...(Object.hasOwn(data, "skillPath")
      ? { skillPath: swarmStatePath(data.skillPath, 196) }
      : {}),
    names,
  };
}

export function parseSwarmRootState(value: unknown): SwarmRootState {
  const data = record(value);
  if (data.v === 8) {
    if (
      Object.keys(data).sort().join() !==
      "appPath,bindingPath,configUrl,skillPath,templatePath,v"
    )
      throw new Error("Invalid Swarm v8 root entry.");
    return {
      v: 8,
      configUrl: swarmStateConfigUrl(data.configUrl),
      appPath: swarmStatePath(data.appPath, 196),
      bindingPath: swarmStatePath(data.bindingPath, 196),
      skillPath: swarmStatePath(data.skillPath, 196),
      templatePath: swarmStatePath(data.templatePath, 196),
    };
  }
  if (data.v === 7) {
    if (
      Object.keys(data).sort().join() !==
      "configUrl,registryPath,skillPath,templatePath,v"
    )
      throw new Error("Invalid Swarm v7 root entry.");
    return {
      v: 7,
      configUrl: swarmStateConfigUrl(data.configUrl),
      templatePath: swarmStatePath(data.templatePath, 196),
      registryPath: swarmStatePath(data.registryPath, 196),
      skillPath: swarmStatePath(data.skillPath, 196),
    };
  }
  throw new Error("Invalid Swarm root entry.");
}

export function resolveSwarmRootPaths(
  state: SwarmRootState,
): ResolvedSwarmRootPaths {
  if (state.v === 8) {
    return {
      rootVersion: 8,
      appPath: state.appPath,
      bindingPath: state.bindingPath,
      registryPath: state.bindingPath,
      skillPath: state.skillPath,
      templatePath: state.templatePath,
    };
  }
  return {
    rootVersion: 7,
    appPath: DEFAULT_SWARM_APP_PATH,
    bindingPath: state.registryPath,
    registryPath: state.registryPath,
    skillPath: state.skillPath,
    templatePath: state.templatePath,
  };
}
