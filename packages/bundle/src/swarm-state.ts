import { encodeSchema } from "./schema.js";
import {
  legacyV7SwarmRootType,
  swarmRootType,
  swarmStateType,
  previousSwarmStateType,
  legacySwarmStateType,
} from "./swarm-state-contract.js";
export * from "./swarm-state-contract.js";

export const swarmRootSchema = await encodeSchema(swarmRootType);
export const legacyV7SwarmRootSchema = await encodeSchema(
  legacyV7SwarmRootType,
);
export const swarmStateSchema = await encodeSchema(swarmStateType);
export const previousSwarmStateSchema = await encodeSchema(
  previousSwarmStateType,
);
export const legacySwarmStateSchema = await encodeSchema(legacySwarmStateType);
