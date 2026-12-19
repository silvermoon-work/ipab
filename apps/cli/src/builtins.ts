import { builtinAppSchema } from "./app-definition.js";

export interface BuiltinContentSnapshot {
  readonly blocks: ReadonlyMap<string, Uint8Array>;
}

async function loadBuiltins(): Promise<BuiltinContentSnapshot> {
  const blocks = new Map<string, Uint8Array>();
  const appSchema = await builtinAppSchema();
  blocks.set(appSchema.cid.toString(), appSchema.bytes);
  return { blocks };
}

let loaded: Promise<BuiltinContentSnapshot> | undefined;
export function builtinContent(): Promise<BuiltinContentSnapshot> {
  return (loaded ??= loadBuiltins());
}
