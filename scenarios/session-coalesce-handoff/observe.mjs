import { observeHostStopped } from "../harness/host-lifecycle.mjs";

export async function observe(ctx) {
  const stopped = await observeHostStopped(ctx);
  return {
    ...stopped,
    preStop: ctx.state?.preStopObservation ?? null,
  };
}
