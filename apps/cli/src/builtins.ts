import { builtinAppSchema } from "./app-definition.js";
import { builtinTemplateSchema } from "./template-definition.js";

export interface BuiltinContentSnapshot {
  readonly blocks: ReadonlyMap<string, Uint8Array>;
}

async function loadBuiltins(): Promise<BuiltinContentSnapshot> {
  const blocks = new Map<string, Uint8Array>();
  for (const schema of [
    await builtinAppSchema(),
    await builtinTemplateSchema(),
  ]) {
    const cid = schema.cid.toString();
    blocks.set(cid, schema.bytes);
  }
  return { blocks };
}

let loaded: ReturnType<typeof loadBuiltins> | undefined;
export function builtinContent(): Promise<BuiltinContentSnapshot> {
  return (loaded ??= loadBuiltins());
}
