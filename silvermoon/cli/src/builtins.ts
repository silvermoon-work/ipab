import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export type BuiltinKey =
  | "checkRunner"
  | "projectCheck"
  | "ideaCheck"
  | "commitCheck"
  | "ideaTemplate"
  | "silvermoonSkill";

export interface BuiltinAsset {
  readonly file: string;
  readonly cid: string;
  readonly localName: string;
}

export interface BuiltinEventSchemaAsset {
  readonly version: string;
  readonly file: string;
  readonly cid: string;
  readonly localName: string;
}

export const BUILTIN_EVENT_SCHEMA_OWNER = "silvermoon:builtin:event-schemas";

export type BuiltinManifest = Record<BuiltinKey, BuiltinAsset> & {
  readonly eventSchemas: readonly BuiltinEventSchemaAsset[];
  readonly currentEventSchemaLocalName: string;
};

export const BUILTIN_KEYS: readonly BuiltinKey[] = [
  "checkRunner",
  "projectCheck",
  "ideaCheck",
  "commitCheck",
  "ideaTemplate",
  "silvermoonSkill",
];

export function builtinsDirectory(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "builtins");
}

export function builtinCarPath(asset: BuiltinAsset): string {
  return join(builtinsDirectory(), asset.file);
}

export function builtinEventSchemaPath(
  asset: BuiltinEventSchemaAsset,
  dir: string = builtinsDirectory(),
): string {
  return join(dir, asset.file);
}

export async function loadBuiltinManifest(
  dir: string = builtinsDirectory(),
): Promise<BuiltinManifest> {
  const raw = await readFile(join(dir, "manifest.json"), "utf8");
  return JSON.parse(raw) as BuiltinManifest;
}
