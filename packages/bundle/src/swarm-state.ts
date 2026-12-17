import { encodeSchema } from "./schema.js";
import { swarmRootType } from "./swarm-state-contract.js";
import type { SchemaBlock } from "./types.js";
export * from "./swarm-state-contract.js";

let cachedSwarmRootSchema: Promise<SchemaBlock> | undefined;

export function getSwarmRootSchema(): Promise<SchemaBlock> {
  cachedSwarmRootSchema ??= encodeSchema(swarmRootType);
  return cachedSwarmRootSchema;
}
