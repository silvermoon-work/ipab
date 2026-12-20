import { parseJsonStdout } from "../harness/env-isolation.mjs";
import { isPidAlive } from "../harness/process-ownership.mjs";

export async function observe(ctx) {
  // Check host status first before ephemeral `ensure`-mode service queries.
  const hostStatusRes = await ctx.execIpab(["host", "status", "--json"]);
  const hostStatusText = `${hostStatusRes.stdout}\n${hostStatusRes.stderr}`;
  const hostStopped =
    hostStatusRes.exitCode !== 0 &&
    /HOST_NOT_RUNNING|not running/i.test(hostStatusText);

  const hostPid =
    typeof ctx.state?.hostPid === "number" ? ctx.state.hostPid : null;
  const kernelPid =
    typeof ctx.state?.kernelPid === "number" ? ctx.state.kernelPid : null;

  const listRes = await ctx.execIpab(["service", "list", "--json"]);
  const inspectRes = await ctx.execIpab([
    "service",
    "inspect",
    "svc-echo",
    "--json",
  ]);

  return {
    hostStopped,
    hostStatusExitCode: hostStatusRes.exitCode,
    hostPid,
    hostPidAlive: hostPid !== null ? isPidAlive(hostPid) : false,
    kernelPid,
    kernelPidAlive: kernelPid !== null ? isPidAlive(kernelPid) : false,
    serviceListExitCode: listRes.exitCode,
    services:
      listRes.exitCode === 0
        ? (parseJsonStdout(listRes, "observe service list").services ?? [])
        : [],
    serviceInspectExitCode: inspectRes.exitCode,
    serviceInspectOutput: `${inspectRes.stdout}\n${inspectRes.stderr}`,
  };
}
