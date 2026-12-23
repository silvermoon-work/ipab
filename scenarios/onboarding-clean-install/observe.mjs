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

  const contentObs = await withObservationHost(ctx, async () => {
    const lsRes = await ctx.execIpab([
      "fs",
      "ls",
      "/",
      "--recursive",
      "--json",
    ]);
    const statRes = await ctx.execIpab([
      "fs",
      "stat",
      "/onboarding/welcome",
      "--json",
    ]);
    const catRes = await ctx.execIpab([
      "fs",
      "cat",
      "/onboarding/welcome",
      "--entry",
    ]);
    const inspectRes = await ctx.execIpab([
      "bundle",
      "inspect",
      "/onboarding/welcome",
      "--json",
    ]);
    return {
      lsExitCode: lsRes.exitCode,
      entries:
        lsRes.exitCode === 0
          ? parseJsonStdout(lsRes, "observe fs ls").entries
          : [],
      statExitCode: statRes.exitCode,
      stat:
        statRes.exitCode === 0
          ? parseJsonStdout(statRes, "observe welcome stat")
          : null,
      catExitCode: catRes.exitCode,
      entryContent: catRes.stdout,
      inspectExitCode: inspectRes.exitCode,
      inspect:
        inspectRes.exitCode === 0
          ? parseJsonStdout(inspectRes, "observe welcome inspect")
          : null,
    };
  });

  return {
    artifactProvenance: ctx.state?.artifactProvenance ?? null,
    hostStopped,
    hostStatusExitCode: hostStatusRes.exitCode,
    hostPid,
    hostPidAlive,
    kernelPid,
    kernelPidAlive,
    ...contentObs,
  };
}
