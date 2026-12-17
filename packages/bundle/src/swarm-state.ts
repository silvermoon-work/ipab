import { encodeSchema } from "./schema.js";
import { swarmRootType } from "./swarm-state-contract.js";
export * from "./swarm-state-contract.js";

export const swarmRootSchema = await encodeSchema(swarmRootType);
