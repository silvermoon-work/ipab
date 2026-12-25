import { ChildProcess, spawn } from "node:child_process";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { runCli, type IO } from "../src/cli.js";
import type { WorkbenchClient } from "../src/workbench-client.js";

vi.mock("node:child_process", { spy: true });

const cid = "bafybeigdyrzt5sfp7udm7hu76uh7y26nf3efuylqabf3oclgtqy55fbzdi";
const webUrl = "http://127.0.0.1:49152/a/browser-example";

async function open(
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
  command: "open" | "exec" = "open",
) {
  const activityOpen = vi.fn().mockResolvedValue({
    disposition: "created",
    activityId: "act-browser",
    sessionId: null,
    attachmentId: "attachment-1",
    webUrl,
  });
  const client = {
    activityOpen,
    content: {
      inspect: vi.fn().mockResolvedValue({
        cid,
        node: { kind: "file", size: "1" },
      }),
    },
  } as unknown as WorkbenchClient;
  const io = {
    out: vi.fn<IO["out"]>(),
    err: vi.fn<IO["err"]>(),
    tty: false,
    stdoutIsTty: false,
    confirm: vi.fn<IO["confirm"]>(),
  } satisfies IO;
  const args =
    command === "open"
      ? ["open", "/note.md", "--app", cid]
      : [
          "exec",
          cid,
          "--participant",
          "browser-test",
          "--lease-ttl-ms",
          "12000",
        ];
  expect(
    await runCli(args, io, env, {
      workbenchClient: client,
      localTrustStoreDeps: { platform },
    }),
  ).toBe(0);
  expect(io.out).toHaveBeenCalledExactlyOnceWith(
    `created activity act-browser (session=pending, attachment=attachment-1)\nWeb UI: ${webUrl}`,
  );
  return { io, activityOpen };
}

describe("session browser dispatch", { tags: ["mock"] }, () => {
  beforeEach(() => {
    vi.mocked(spawn).mockReset();
    vi.mocked(spawn).mockImplementation(() => {
      throw new Error("Unexpected browser launch");
    });
  });

  it.each([
    ["win32", {}, "rundll32.exe", ["url.dll,FileProtocolHandler", webUrl]],
    ["darwin", {}, "open", [webUrl]],
    ["linux", { DISPLAY: ":99" }, "xdg-open", [webUrl]],
    ["linux", { WAYLAND_DISPLAY: "wayland-test" }, "xdg-open", [webUrl]],
  ] as const)(
    "starts the %s desktop opener without waiting for it to exit",
    async (platform, env, browser, args) => {
      const child = new ChildProcess();
      const unref = vi.spyOn(child, "unref").mockImplementation(() => {});
      vi.mocked(spawn).mockImplementation(() => {
        queueMicrotask(() => child.emit("spawn"));
        return child;
      });
      const { io } = await open(platform, env);
      expect(spawn).toHaveBeenCalledExactlyOnceWith(browser, args, {
        shell: false,
        detached: true,
        stdio: "ignore",
      });
      expect(unref).toHaveBeenCalledOnce();
      expect(io.err).not.toHaveBeenCalled();
    },
  );

  it("does not spawn a browser in headless Linux or when exec opts out via env", async () => {
    const headless = await open("linux", {});
    expect(headless.io.err).not.toHaveBeenCalled();
    const exec = await open("win32", { IPAB_NO_BROWSER: "1" }, "exec");
    expect(exec.io.err).not.toHaveBeenCalled();
    expect(exec.activityOpen).toHaveBeenCalledWith(
      expect.objectContaining({
        participantId: "browser-test",
        leaseTtlMs: 12000,
      }),
    );
    expect(spawn).not.toHaveBeenCalled();
  });

  it("retains the manual URL when the child emits an error", async () => {
    vi.mocked(spawn).mockImplementation(() => {
      const child = new ChildProcess();
      queueMicrotask(() => child.emit("error", new Error("opener not found")));
      return child;
    });
    const { io } = await open("darwin", {}, "exec");
    expect(io.err).toHaveBeenCalledExactlyOnceWith(
      `Note: failed to launch browser (opener not found). Open manually: ${webUrl}`,
    );
  });

  it("reports a synchronous launch failure without failing the session", async () => {
    vi.mocked(spawn).mockImplementation(() => {
      throw new Error("opener unavailable");
    });
    const { io } = await open("win32", {});
    expect(io.err).toHaveBeenCalledExactlyOnceWith(
      `Note: failed to launch browser (opener unavailable). Open manually: ${webUrl}`,
    );
  });
});
