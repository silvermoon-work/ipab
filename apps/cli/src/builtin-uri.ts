import { HostError } from "./host-error.js";

export type BuiltinUri =
  | { readonly kind: "app"; readonly name: string; readonly uri: string }
  | { readonly kind: "schema"; readonly name: string; readonly uri: string };

const BUILTIN_PREFIX_RE = /^builtin:/i;
const BUILTIN_SCHEMA_RE = /^builtin:\/\/schema\/([a-z0-9][a-z0-9.-]*)$/i;
const BUILTIN_APP_RE = /^builtin:\/\/([a-z][a-z0-9-]*)$/i;

export const BUILTIN_SCHEMA_CIDS: ReadonlyMap<string, string> = new Map([
  [
    "builtin://schema/node-app.v1",
    "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm",
  ],
  [
    "builtin://schema/project-template.v1",
    "bafyreieosvcalrhqa3brr3zmxuoryztfmqez2y5ugb37kgrsamvq6n6v5u",
  ],
]);

export function isBuiltinReference(input: string): boolean {
  return BUILTIN_PREFIX_RE.test(input);
}

export function isBuiltinUri(input: string): boolean {
  return BUILTIN_SCHEMA_RE.test(input) || BUILTIN_APP_RE.test(input);
}

export function formatBuiltinAppUri(name: string): string {
  return `builtin://${name}`;
}

export function formatBuiltinSchemaUri(name: string): string {
  return `builtin://schema/${name}`;
}

export function parseBuiltinUri(input: string): BuiltinUri | undefined {
  if (!isBuiltinReference(input)) return undefined;
  const schemaMatch = BUILTIN_SCHEMA_RE.exec(input);
  if (schemaMatch) {
    const name = schemaMatch[1]!.toLowerCase();
    return {
      kind: "schema",
      name,
      uri: formatBuiltinSchemaUri(name),
    };
  }
  const appMatch = BUILTIN_APP_RE.exec(input);
  if (appMatch) {
    const name = appMatch[1]!.toLowerCase();
    return {
      kind: "app",
      name,
      uri: formatBuiltinAppUri(name),
    };
  }
  throw new HostError(
    "Invalid builtin URI. Use builtin://<app> or builtin://schema/<name>.",
    2,
    "INVALID_BUILTIN_URI",
  );
}
