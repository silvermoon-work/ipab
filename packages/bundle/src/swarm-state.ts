import { encodeSchema } from "./schema.js";
import {
  swarmStateType,
  previousSwarmStateType,
  legacySwarmStateType,
} from "./swarm-state-contract.js";
export * from "./swarm-state-contract.js";

export const swarmStateSchema = await encodeSchema(swarmStateType);
export const previousSwarmStateSchema = await encodeSchema(
  previousSwarmStateType,
);
export const legacySwarmStateSchema = await encodeSchema(legacySwarmStateType);
