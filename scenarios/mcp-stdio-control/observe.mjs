import { parseJsonStdout } from "../harness/env-isolation.mjs";
import { isPidAlive } from "../harness/process-ownership.mjs";

export async function observe(ctx) {
  const statRes = await ctx.execIpab([
    "fs",
    "stat",
    "/mcp-seed/hello.txt",
    "--json",
  ]);
  const mcpPid =
    typeof ctx.state?.mcpPid === "number" ? ctx.state.mcpPid : null;

  return {
    seedStatExitCode: statRes.exitCode,
    seedStat:
      statRes.exitCode === 0
        ? parseJsonStdout(statRes, "observe mcp seed stat")
        : null,
    mcpPid,
    mcpPidAlive: mcpPid !== null ? isPidAlive(mcpPid) : false,
  };
}
