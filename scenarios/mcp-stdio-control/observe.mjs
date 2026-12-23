import { observeHostStopped } from "../harness/host-lifecycle.mjs";
import { isPidAlive } from "../harness/process-ownership.mjs";

export async function observe(ctx) {
  const mcpPid =
    typeof ctx.state?.mcpPid === "number" ? ctx.state.mcpPid : null;
  const mcpPidAlive = mcpPid !== null ? isPidAlive(mcpPid) : false;
  const postStop = await observeHostStopped(ctx);

  return {
    postStop,
    preStop: ctx.state.preStopObservation ?? null,
    mcpPid,
    mcpPidAlive,
  };
}
