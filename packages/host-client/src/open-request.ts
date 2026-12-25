import type { OpenActivityInput } from "./host-types.js";

/** Build the existing `open` activity request once a caller has resolved its target. */
export function createOpenActivityRequest(input: {
  readonly appCid: string;
  readonly targetId: string;
  readonly argv: readonly string[];
  readonly singleton: boolean;
  readonly forceNew: boolean;
  readonly participantId: string;
  readonly leaseTtlMs?: number;
}): OpenActivityInput {
  return { ...input, canonicalTargetIdentity: input.targetId };
}
