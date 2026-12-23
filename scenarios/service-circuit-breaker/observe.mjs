import { parseJsonStdout } from "../harness/env-isolation.mjs";
import { withObservationHost } from "../harness/host-lifecycle.mjs";
import { isPidAlive } from "../harness/process-ownership.mjs";

export async function observe(ctx) {
  // Check host status BEFORE starting the temporary observation host.
  const hostStatusRes = await ctx.execIpab(["host", "status", "--json"]);
  const hostStatusText = `${hostStatusRes.stdout}\n${hostStatusRes.stderr}`;
  const hostStopped =
    hostStatusRes.exitCode !== 0 &&
    /HOST_NOT_RUNNING|not running/i.test(hostStatusText);

  const hostPid =
    typeof ctx.state?.hostPid === "number" ? ctx.state.hostPid : null;
  const kernelPid =
    typeof ctx.state?.kernelPid === "number" ? ctx.state.kernelPid : null;
  const hostPidAlive = hostPid !== null ? isPidAlive(hostPid) : false;
  const kernelPidAlive = kernelPid !== null ? isPidAlive(kernelPid) : false;

  const serviceObs = await withObservationHost(ctx, async () => {
    const listRes = await ctx.execIpab(["service", "list", "--json"]);
    const inspectRes = await ctx.execIpab([
      "service",
      "inspect",
      "svc-echo",
      "--json",
    ]);
    return {
      serviceListExitCode: listRes.exitCode,
      services:
        listRes.exitCode === 0
          ? (parseJsonStdout(listRes, "observe service list").services ?? [])
          : [],
      serviceInspectExitCode: inspectRes.exitCode,
      serviceInspectOutput: `${inspectRes.stdout}\n${inspectRes.stderr}`,
    };
  });

  return {
    hostStopped,
    hostStatusExitCode: hostStatusRes.exitCode,
    hostPid,
    hostPidAlive,
    kernelPid,
    kernelPidAlive,
    ...serviceObs,
  };
}
