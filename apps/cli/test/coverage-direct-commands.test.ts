import { beforeEach, describe, expect, it, vi } from "vitest";
import type { IO } from "../src/cli/format.js";
import type { Parsed } from "../src/cli/parse.js";
import * as daemonModule from "../src/daemon.js";
import * as daemonClientModule from "../src/daemon-client.js";
import { runDirectCommand } from "../src/cli/direct-commands.js";

vi.mock("../src/daemon.js", async (original) => {
  const actual = await original<typeof daemonModule>();
  return {
    ...actual,
    daemonStatus: vi.fn(),
    stopDaemon: vi.fn(),
  };
});

vi.mock("../src/daemon-client.js", async (original) => {
  const actual = await original<typeof daemonClientModule>();
  return {
    ...actual,
    DaemonClient: vi.fn(),
  };
});

function makeIo() {
  const out: string[] = [];
  const err: string[] = [];
  const emitted: Array<{ result: unknown; human: string }> = [];
  const io: IO = {
    tty: false,
    out: (text: string) => out.push(text),
    err: (text: string) => err.push(text),
    confirm: () => Promise.resolve(true),
  };
  const emitDirect = (result: unknown, human: string) => {
    emitted.push({ result, human });
  };
  return { io, out, err, emitted, emitDirect };
}

describe(
  "CLI direct-commands daemon status and stop formatting branches",
  { tags: ["mock"] },
  () => {
    beforeEach(() => {
      vi.clearAllMocks();
    });

    it("formats daemon status with managementSlotInUse, omitted tier counts, unknown memory bytes, and recentReclaimsCount", async () => {
      vi.mocked(daemonModule.daemonStatus).mockResolvedValueOnce({
        running: true,
        pid: 999,
        port: 4321,
        stateDir: "D:\\state",
        startedAt: "2026-12-18T00:00:00Z",
        uptimeMs: 12_500,
        activeSessions: 2,
        totalSessions: 5,
        swarmsCount: 2,
      });
      vi.mocked(daemonClientModule.DaemonClient).mockImplementationOnce(
        function () {
          return {
            daemon: {
              status: vi.fn(() =>
                Promise.resolve({
                  activeSlots: 2,
                  maxSessions: 8,
                  managementSlotInUse: true,
                  tierCounts: { foreground: 1 },
                  memoryPressure: {
                    state: "elevated",
                    managedSessionsMemoryBytes: null,
                    daemonRssBytes: null,
                    unknownMemorySessions: 2,
                  },
                  recentReclaimsCount: 3,
                }),
              ),
            },
          } as never;
        },
      );

      const { io, emitted, emitDirect } = makeIo();
      const parsed = {
        path: "daemon status",
        positional: [],
        options: {},
        flags: { json: false },
      } as unknown as Parsed;

      const code = await runDirectCommand(
        parsed,
        "D:\\state",
        io,
        {},
        emitDirect,
      );
      expect(code).toBe(0);
      const rendered = emitted[0]?.human ?? "";
      expect(rendered).toContain("(+1 management slot)");
      expect(rendered).toContain("background_retained=0");
      expect(rendered).toContain(
        "managed=unknown, daemonRss=unknown, unknown=2",
      );
      expect(rendered).toContain("Recent Reclaims: 3");
    });

    it("passes force: true on daemon stop --force", async () => {
      vi.mocked(daemonModule.stopDaemon).mockResolvedValueOnce({
        stopped: true,
        pid: 999,
        stateDir: "D:\\state",
      } as never);

      const { io, emitted, emitDirect } = makeIo();
      const parsed = {
        path: "daemon stop",
        positional: [],
        options: { force: true },
        flags: { json: false },
      } as unknown as Parsed;

      const code = await runDirectCommand(
        parsed,
        "D:\\state",
        io,
        {},
        emitDirect,
      );
      expect(code).toBe(0);
      expect(daemonModule.stopDaemon).toHaveBeenCalledWith("D:\\state", {
        force: true,
      });
      expect(emitted[0]?.human).toContain("Stopped daemon");
    });
  },
);
