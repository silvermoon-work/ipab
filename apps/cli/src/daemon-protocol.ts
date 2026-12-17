export interface DaemonPathConflictEntry {
  readonly path: string;
  readonly expectedCid: string | null;
  readonly actualCid: string | null;
  readonly baseCid: string | null;
  readonly oursCid: string | null;
  readonly theirsCid: string | null;
}

export interface DaemonPathConflictDetails {
  readonly path: string;
  readonly expectedCid: string | null;
  readonly actualCid: string | null;
  readonly baseCid: string | null;
  readonly oursCid: string | null;
  readonly theirsCid: string | null;
  readonly seq?: number;
  readonly headCid?: string;
  readonly conflicts: readonly DaemonPathConflictEntry[];
}

export interface DaemonErrorPayload {
  code: string;
  message: string;
  exitCode: number;
  phase: string;
  details?: Record<string, unknown>;
}

export type DaemonNdjsonFrame =
  | { type: "diagnostic"; text: string; progress?: boolean }
  | { type: "result"; data: unknown }
  | ({ type: "error" } & DaemonErrorPayload);

export interface DaemonHealthDto {
  readonly status: "ok";
  readonly pid: number;
  readonly stateDir: string;
  readonly startedAt: string;
  readonly uptimeMs: number;
  readonly activeSessions: number;
  readonly totalSessions: number;
  readonly swarmsCount: number;
}

export interface DaemonStoreImportRequestDto {
  readonly carPath?: string;
  readonly sourcePath?: string;
  readonly mode?: "bundle" | "source";
}

export interface DaemonSwarmFsLsRequestDto {
  readonly kind?: "fs" | "templates" | "register" | "skills";
  readonly swarm?: string;
  readonly target?: string;
  readonly path?: string;
  readonly recursive?: boolean;
  readonly all?: boolean;
  readonly refresh?: boolean;
}

export interface DaemonSwarmFsStatRequestDto {
  readonly swarm?: string;
  readonly target?: string;
  readonly path?: string;
  readonly refresh?: boolean;
}

export interface DaemonSwarmFsSetRequestDto {
  readonly kind?: "fs" | "publish" | "template" | "register" | "skill";
  readonly swarm: string;
  readonly path?: string;
  readonly name?: string;
  readonly cid?: string;
  readonly source?: string;
  readonly appLocalFallbackPath?: string;
  readonly expect?: string;
  readonly replace?: boolean;
  readonly validator?: "template" | "app" | "bundle";
}

export interface DaemonSwarmFsRmRequestDto {
  readonly kind?: "fs" | "template" | "register" | "skill";
  readonly swarm: string;
  readonly path?: string;
  readonly name?: string;
  readonly schema?: string;
  readonly expect?: string;
}

export interface DaemonSwarmSearchRequestDto {
  readonly swarm?: string;
  readonly swarms?: readonly string[];
  readonly q: string;
  readonly kind?: "all" | "bundle" | "dir" | "file";
  readonly prefix?: string;
  readonly schema?: string;
  readonly limit?: number;
  readonly offset?: number;
}

export interface DaemonSessionNoteSetRequestDto {
  readonly note: string | null;
  readonly expectedNoteVersion: number;
}

export const DAEMON_API_ROUTES = Object.freeze({
  health: "/health",
  mcp: "/mcp",
  storeImport: "/v1/store/import",
  storeExport: "/v1/store/export",
  storeInspect: "/v1/store/inspect",
  storeGc: "/v1/store/gc",
  storeUsage: "/v1/store/usage",
  publish: "/v1/publish",
  get: "/v1/get",
  swarmsList: "/v1/swarms",
  swarmsFsLs: "/v1/swarms/fs/ls",
  swarmsFsStat: "/v1/swarms/fs/stat",
  swarmsFsCat: "/v1/swarms/fs/cat",
  swarmsFsSet: "/v1/swarms/fs/set",
  swarmsFsRm: "/v1/swarms/fs/rm",
  swarmsSearch: "/v1/swarms/search",
  swarmsBindingsResolve: "/v1/swarms/bindings/resolve",
  swarmsGovernanceProfile: "/v1/swarms/governance/profile",
  runsPrepare: "/v1/runs/prepare",
  runsList: "/v1/runs/list",
  runsRemove: "/v1/runs/remove",
  hostConfig: "/v1/host/config",
  hostSkillsSync: "/v1/host/skills/sync",
  sessions: "/v1/sessions",
  daemonStatus: "/v1/daemon/status",
  daemonShutdown: "/v1/daemon/shutdown",
});

export interface EncodedBytes {
  __ipabBytes: string;
}

export interface EscapedIpcObject {
  __ipabEscaped: Record<string, unknown>;
}

const BYTES_SENTINEL = "__ipabBytes";
const ESCAPED_SENTINEL = "__ipabEscaped";

export function encodeIpcValue(value: unknown): unknown {
  if (value instanceof Uint8Array) {
    return {
      __ipabBytes: Buffer.from(
        value.buffer,
        value.byteOffset,
        value.byteLength,
      ).toString("base64"),
    } satisfies EncodedBytes;
  }
  if (Array.isArray(value)) {
    return value.map((item) => encodeIpcValue(item));
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    const keys = Object.keys(value);
    for (const [k, v] of Object.entries(value)) {
      out[k] = encodeIpcValue(v);
    }
    if (
      keys.length === 1 &&
      (keys[0] === BYTES_SENTINEL || keys[0] === ESCAPED_SENTINEL)
    ) {
      return {
        __ipabEscaped: out,
      } satisfies EscapedIpcObject;
    }
    return out;
  }
  return value;
}

export function decodeIpcValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => decodeIpcValue(item));
  }
  if (value && typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (
      keys.length === 1 &&
      keys[0] === BYTES_SENTINEL &&
      typeof record.__ipabBytes === "string"
    ) {
      return new Uint8Array(Buffer.from(record.__ipabBytes, "base64"));
    }
    if (
      keys.length === 1 &&
      keys[0] === ESCAPED_SENTINEL &&
      record.__ipabEscaped &&
      typeof record.__ipabEscaped === "object" &&
      !Array.isArray(record.__ipabEscaped)
    ) {
      const inner = record.__ipabEscaped as Record<string, unknown>;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(inner)) {
        out[k] = decodeIpcValue(v);
      }
      return out;
    }
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(record)) {
      out[k] = decodeIpcValue(v);
    }
    return out;
  }
  return value;
}
