import {
  parseSwarmRootState,
  parseSwarmState,
  swarmStatePath,
} from "@ipab/bundle/swarm-state/contract";
import { CID } from "multiformats/cid";

export const LOCAL_SWARM_URL =
  "https://example.invalid/v1/0000000000000000/0000000000000000";

export function isLocalSwarmUrl(configUrl: string | undefined): boolean {
  return configUrl === LOCAL_SWARM_URL;
}

export type State =
  | ReturnType<typeof parseSwarmState>
  | (ReturnType<typeof parseSwarmRootState> & {
      names: Record<string, string>;
    });
export interface Snapshot {
  cid: string;
  state: State;
  directory?: Directory;
  canInspect: boolean;
  canCheck: boolean;
}
export type FileEntry = {
  name: string;
  cid: string;
  kind: "directory" | "bundle" | "file";
};
export type Directory = {
  path: string;
  cid: string;
  entries: FileEntry[];
};
export function directoryPath(value: unknown): string {
  const path = text(value);
  if (
    path &&
    (path.includes("\\") ||
      [...path].some(
        (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
      ) ||
      path.split("/").some((part) => !part || part === "." || part === ".."))
  )
    throw new Error("Expected a safe relative UnixFS path");
  if (path.split("/").length > 64)
    throw new Error("Directory path exceeds 64 levels");
  return path;
}
export function parseDirectory(value: unknown): Directory {
  const data = record(value);
  if (!Array.isArray(data.entries) || data.entries.length > 1000)
    throw new Error("Directory exceeds the 1000-entry limit");
  const seen = new Set<string>();
  const entries = data.entries.map((value: unknown): FileEntry => {
    const entry = record(value);
    const name = directoryPath(entry.name);
    if (!name || name.includes("/") || seen.has(name))
      throw new Error("Invalid or duplicate directory entry");
    seen.add(name);
    const kind = text(entry.kind);
    if (kind !== "directory" && kind !== "bundle" && kind !== "file")
      throw new Error("Invalid directory entry kind");
    return {
      name,
      cid: canonicalCid(entry.cid),
      kind,
    };
  });
  return {
    path: directoryPath(data.path),
    cid: canonicalCid(data.cid),
    entries,
  };
}
function canonicalCid(value: unknown): string {
  const cid = text(value, 256);
  if (CID.parse(cid).toV1().toString() !== cid)
    throw new Error("Expected an exact canonical CID");
  return cid;
}
export const categories = [
  "All",
  "Content",
  "Templates",
  "Apps registry",
  "Skills",
] as const;
export type Category = (typeof categories)[number];

export function categoryFor(name: string, state: State): Category {
  const prefixes: [string | undefined, Category][] = [
    [state.templatePath, "Templates"],
    [state.registryPath, "Apps registry"],
    [state.skillPath, "Skills"],
  ];
  // Longest prefix wins; equal prefixes keep Templates, registry, Skills order.
  const matches = prefixes
    .filter(
      (item): item is [string, Category] =>
        item[0] !== undefined &&
        (name === item[0] || name.startsWith(`${item[0]}/`)),
    )
    .sort((a, b) => b[0].length - a[0].length);
  return matches[0]?.[1] ?? "Content";
}

export function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error("Expected an object");
  return value as Record<string, unknown>;
}
export function text(value: unknown, maximum = 4096): string {
  if (typeof value !== "string" || value.length > maximum)
    throw new Error("Invalid text response");
  return value;
}
function parseExplorerState(value: unknown): State {
  const data = record(value);
  if (data.v === 7) {
    const { names: rawNames, ...rootFields } = data;
    const rootState = parseSwarmRootState(rootFields);
    const names = Object.fromEntries(
      Object.entries(record(rawNames)).map(([name, target]) => {
        swarmStatePath(name);
        if (
          typeof target !== "string" ||
          CID.parse(target).toV1().toString() !== target
        )
          throw new Error("State Names require exact canonical CIDs.");
        return [name, target];
      }),
    );
    return { ...rootState, names };
  }
  return parseSwarmState(value);
}
export function parseSnapshot(value: unknown): Snapshot {
  const data = record(value);
  if (
    typeof data.canInspect !== "boolean" ||
    typeof data.canCheck !== "boolean"
  )
    throw new Error("Invalid Explorer capabilities");
  return {
    cid: text(data.cid, 256),
    state: parseExplorerState(data.state),
    canInspect: data.canInspect,
    canCheck: data.canCheck,
    ...(data.directory !== undefined
      ? { directory: parseDirectory(data.directory) }
      : {}),
  };
}
export type Inspection = {
  targetCid: string;
  cid: string;
  title: string;
  contentType: string;
  schemaCid: string;
  entry: string;
};
export function parseInspection(value: unknown): Inspection {
  const data = record(value);
  return {
    targetCid: text(data.targetCid, 256),
    cid: text(data.cid, 256),
    title: text(data.title),
    contentType: text(data.contentType),
    schemaCid: text(data.schemaCid, 256),
    entry: text(data.entry),
  };
}
export type Current = {
  stateCid: string;
  publicationCid?: string;
  owner: string;
};
export function parseCurrent(value: unknown): Current {
  const data = record(value);
  return {
    stateCid: text(data.stateCid, 256),
    ...(data.publicationCid !== undefined
      ? { publicationCid: text(data.publicationCid, 256) }
      : {}),
    owner: text(data.owner, 256),
  };
}
export interface Actions {
  list?: (path: string, signal: AbortSignal) => Promise<Directory>;
  inspect: (name: string, signal: AbortSignal) => Promise<Inspection>;
  check: (signal: AbortSignal) => Promise<Current>;
  view: (cid: string, signal: AbortSignal) => Promise<Snapshot>;
}
