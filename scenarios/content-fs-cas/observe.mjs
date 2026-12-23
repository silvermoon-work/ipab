import { parseJsonStdout } from "../harness/env-isolation.mjs";
import { withObservationHost } from "../harness/host-lifecycle.mjs";

export async function observe(ctx) {
  return await withObservationHost(ctx, async () => {
    const lsRes = await ctx.execIpab([
      "fs",
      "ls",
      "/",
      "--recursive",
      "--json",
    ]);
    const noteStatRes = await ctx.execIpab([
      "fs",
      "stat",
      "/notes/hello.txt",
      "--json",
    ]);
    const noteCatRes = await ctx.execIpab(["fs", "cat", "/notes/hello.txt"]);
    const guideStatRes = await ctx.execIpab([
      "fs",
      "stat",
      "/docs/guide",
      "--json",
    ]);
    const guideEntryRes = await ctx.execIpab([
      "fs",
      "cat",
      "/docs/guide",
      "--entry",
    ]);
    const guideAssetRes = await ctx.execIpab([
      "fs",
      "cat",
      "/docs/guide/assets/detail.txt",
    ]);
    const bundleInspectRes = await ctx.execIpab([
      "bundle",
      "inspect",
      "/docs/guide",
      "--json",
    ]);

    return {
      lsExitCode: lsRes.exitCode,
      entries:
        lsRes.exitCode === 0
          ? parseJsonStdout(lsRes, "observe fs ls").entries
          : [],
      noteStatExitCode: noteStatRes.exitCode,
      noteStat:
        noteStatRes.exitCode === 0
          ? parseJsonStdout(noteStatRes, "observe note stat")
          : null,
      noteCatExitCode: noteCatRes.exitCode,
      noteContent: noteCatRes.stdout,
      guideStatExitCode: guideStatRes.exitCode,
      guideStat:
        guideStatRes.exitCode === 0
          ? parseJsonStdout(guideStatRes, "observe guide stat")
          : null,
      guideEntryExitCode: guideEntryRes.exitCode,
      guideEntryContent: guideEntryRes.stdout,
      guideAssetExitCode: guideAssetRes.exitCode,
      guideAssetContent: guideAssetRes.stdout,
      bundleInspectExitCode: bundleInspectRes.exitCode,
      bundleInspect:
        bundleInspectRes.exitCode === 0
          ? parseJsonStdout(bundleInspectRes, "observe bundle inspect")
          : null,
    };
  });
}
