import { HostError } from "./host-error.js";

export type BuiltinUri = {
  readonly kind: "schema";
  readonly name: string;
  readonly uri: string;
};

const BUILTIN_PREFIX_RE = /^builtin:/i;
const BUILTIN_SCHEMA_RE = /^builtin:\/\/schema\/([a-z0-9][a-z0-9.-]*)$/i;

export const BUILTIN_NODE_APP_SCHEMA_URI = "builtin://schema/node-app.v1";
export const BUILTIN_NODE_APP_SCHEMA_CID =
  "bafyreifualoac4ddlzl63jlfstz4xsq75cai5t6ywu3j3khhyukoccmybm";
export const BUILTIN_PROJECT_TEMPLATE_SCHEMA_URI =
  "builtin://schema/project-template.v1";
export const BUILTIN_PROJECT_TEMPLATE_SCHEMA_CID =
  "bafyreieosvcalrhqa3brr3zmxuoryztfmqez2y5ugb37kgrsamvq6n6v5u";

export const BUILTIN_SCHEMA_CIDS: ReadonlyMap<string, string> = new Map([
  [BUILTIN_NODE_APP_SCHEMA_URI, BUILTIN_NODE_APP_SCHEMA_CID],
  [BUILTIN_PROJECT_TEMPLATE_SCHEMA_URI, BUILTIN_PROJECT_TEMPLATE_SCHEMA_CID],
]);

export function isBuiltinReference(input: string): boolean {
  return BUILTIN_PREFIX_RE.test(input);
}

export function isBuiltinUri(input: string): boolean {
  return BUILTIN_SCHEMA_RE.test(input);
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
  throw new HostError(
    `Invalid builtin URI "${input}". Built-in URIs are reserved for packaged schemas (e.g. ${BUILTIN_NODE_APP_SCHEMA_URI}); built-in App URIs are unsupported. Use a bare App name in ipab/apps/<name> (e.g. console), an ipab:// URI, a CID, or a local path instead.`,
    2,
    "INVALID_BUILTIN_URI",
  );
}
