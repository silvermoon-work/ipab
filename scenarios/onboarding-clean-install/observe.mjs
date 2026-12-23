import { observeHostStopped } from "../harness/host-lifecycle.mjs";

export async function observe(ctx) {
  const stopped = await observeHostStopped(ctx);
  return {
    artifactProvenance: ctx.state?.artifactProvenance ?? null,
    ...stopped,
    preStop: ctx.state?.preStopObservation ?? null,
  };
}
