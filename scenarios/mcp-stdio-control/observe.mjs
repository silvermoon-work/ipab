import { parseJsonStdout } from "../harness/env-isolation.mjs";
import { withObservationHost } from "../harness/host-lifecycle.mjs";
import { isPidAlive } from "../harness/process-ownership.mjs";

export async function observe(ctx) {
  const mcpPid =
    typeof ctx.state?.mcpPid === "number" ? ctx.state.mcpPid : null;
  const mcpPidAlive = mcpPid !== null ? isPidAlive(mcpPid) : false;

  const seedObs = await withObservationHost(ctx, async () => {
    const statRes = await ctx.execIpab([
      "fs",
      "stat",
      "/mcp-seed/hello.txt",
      "--json",
    ]);
    return {
      seedStatExitCode: statRes.exitCode,
      seedStat:
        statRes.exitCode === 0
          ? parseJsonStdout(statRes, "observe mcp seed stat")
          : null,
    };
  });

  return {
    ...seedObs,
    mcpPid,
    mcpPidAlive,
  };
}
