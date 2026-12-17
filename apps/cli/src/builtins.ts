import { builtinAppSchema } from "./app-definition.js";
import { builtinTemplateSchema } from "./template-definition.js";

export interface BuiltinAppEntry {
  readonly name: string;
  readonly uri: string;
  readonly cid: string;
  readonly owner: string;
  readonly title: string;
  readonly schemaCid: string;
  readonly reserved?: boolean;
}

export interface BuiltinContentSnapshot {
  readonly apps: readonly BuiltinAppEntry[];
  readonly blocks: ReadonlyMap<string, Uint8Array>;
  readonly defaults: ReadonlyMap<string, string>;
  readonly appCids: ReadonlyMap<string, string>;
  readonly reservedAppNames: ReadonlySet<string>;
}

const EMPTY_APPS: readonly BuiltinAppEntry[] = Object.freeze([]);
const EMPTY_DEFAULTS: ReadonlyMap<string, string> = new Map();
const EMPTY_APP_CIDS: ReadonlyMap<string, string> = new Map();
const EMPTY_RESERVED_NAMES: ReadonlySet<string> = new Set();

async function loadBuiltins(): Promise<BuiltinContentSnapshot> {
  const blocks = new Map<string, Uint8Array>();
  for (const schema of [
    await builtinAppSchema(),
    await builtinTemplateSchema(),
  ]) {
    blocks.set(schema.cid.toString(), schema.bytes);
  }
  return {
    apps: EMPTY_APPS,
    blocks,
    defaults: EMPTY_DEFAULTS,
    appCids: EMPTY_APP_CIDS,
    reservedAppNames: EMPTY_RESERVED_NAMES,
  };
}

let loaded: Promise<BuiltinContentSnapshot> | undefined;
export function builtinContent(): Promise<BuiltinContentSnapshot> {
  return (loaded ??= loadBuiltins());
}
