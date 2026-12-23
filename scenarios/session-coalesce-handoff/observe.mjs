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

  const sessionObs = await withObservationHost(ctx, async () => {
    const listRes = await ctx.execIpab(["session", "list", "--json"]);
    const activities =
      listRes.exitCode === 0
        ? (parseJsonStdout(listRes, "observe session list").activities ?? [])
        : [];

    // Discover target activity (works in both E2E and Agent Eval without relying on ctx.state).
    const targetActivity =
      activities.find(
        (entry) => entry.activity?.activityId === ctx.state?.activityId,
      ) ??
      activities.find(
        (entry) =>
          entry.activity?.targetId === "/docs/handoff.md" ||
          entry.activity?.canonicalTargetIdentity === "/docs/handoff.md",
      ) ??
      activities[0] ??
      null;

    const activityId = targetActivity?.activity?.activityId ?? null;

    let noteGetRes = null;
    let noteHistoryRes = null;
    if (activityId) {
      noteGetRes = await ctx.execIpab([
        "session",
        "note",
        "get",
        activityId,
        "--json",
      ]);
      noteHistoryRes = await ctx.execIpab([
        "session",
        "note",
        "history",
        activityId,
        "--json",
      ]);
    }

    return {
      listExitCode: listRes.exitCode,
      activityCount: activities.length,
      activityId,
      activity: targetActivity?.activity ?? null,
      noteGetExitCode: noteGetRes?.exitCode ?? -1,
      note:
        noteGetRes && noteGetRes.exitCode === 0
          ? parseJsonStdout(noteGetRes, "observe session note get")
          : null,
      noteHistoryExitCode: noteHistoryRes?.exitCode ?? -1,
      noteHistory:
        noteHistoryRes && noteHistoryRes.exitCode === 0
          ? parseJsonStdout(noteHistoryRes, "observe session note history")
          : null,
    };
  });

  return {
    hostStopped,
    hostStatusExitCode: hostStatusRes.exitCode,
    hostPid,
    hostPidAlive,
    kernelPid,
    kernelPidAlive,
    ...sessionObs,
  };
}
