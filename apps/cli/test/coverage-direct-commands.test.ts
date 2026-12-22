import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  closeStore,
  formatSearchResults,
  help,
  printable,
  runDuration,
  runTime,
  type IO,
} from "../src/cli/format.js";
import type { Parsed } from "../src/cli/parse.js";
import * as assemblyModule from "../src/assembly.js";
import * as authoringModule from "../src/authoring.js";
import * as cliDaemonModule from "../src/cli-daemon.js";
import * as daemonBootstrapModule from "../src/daemon-bootstrap.js";
import * as daemonModule from "../src/daemon.js";
import * as daemonClientModule from "../src/daemon-client.js";
import * as doctorModule from "../src/doctor.js";
import * as hubCliModule from "../src/hub-cli.js";
import * as mcpBridgeModule from "../src/mcp-bridge.js";
import { runDirectCommand } from "../src/cli/direct-commands.js";

vi.mock("../src/daemon-bootstrap.js", async (original) => {
  const actual = await original<typeof daemonBootstrapModule>();
  return { ...actual, swarmDaemon: vi.fn() };
});

vi.mock("../src/assembly.js", async (original) => {
  const actual = await original<typeof assemblyModule>();
  return { ...actual, assembleBundle: vi.fn() };
});

vi.mock("../src/authoring.js", async (original) => {
  const actual = await original<typeof authoringModule>();
  return { ...actual, buildBundle: vi.fn(), inspectBundle: vi.fn() };
});

vi.mock("../src/cli-daemon.js", async (original) => {
  const actual = await original<typeof cliDaemonModule>();
  return {
    ...actual,
    openCliClient: vi.fn(),
    resolveLocalPathIfPresent: vi.fn((value: string) => Promise.resolve(value)),
  };
});

vi.mock("../src/daemon.js", async (original) => {
  const actual = await original<typeof daemonModule>();
  return {
    ...actual,
    daemonClientEndpoint: vi.fn(),
    daemonStatus: vi.fn(),
    startDaemon: vi.fn(),
    stopDaemon: vi.fn(),
  };
});

vi.mock("../src/doctor.js", async (original) => {
  const actual = await original<typeof doctorModule>();
  return {
    ...actual,
    doctorDevice: vi.fn(),
    doctorText: vi.fn(() => "doctor-output"),
  };
});

vi.mock("../src/hub-cli.js", async (original) => {
  const actual = await original<typeof hubCliModule>();
  return { ...actual, runHubCommand: vi.fn() };
});

vi.mock("../src/mcp-bridge.js", async (original) => {
  const actual = await original<typeof mcpBridgeModule>();
  return { ...actual, runMcpStdioProxy: vi.fn() };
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

    it("handles daemon start for both started and already_running states", async () => {
      vi.mocked(daemonModule.startDaemon).mockImplementationOnce(
        (_dir, _env, onDiagnostic) => {
          onDiagnostic?.("booting");
          return Promise.resolve({
            status: "started",
            pid: 101,
            port: 4001,
            stateDir: "D:\\state",
          } as never);
        },
      );
      const first = makeIo();
      const startParsed = {
        path: "daemon start",
        positional: [],
        options: {},
        flags: { json: false },
      } as unknown as Parsed;
      expect(
        await runDirectCommand(
          startParsed,
          "D:\\state",
          first.io,
          {},
          first.emitDirect,
        ),
      ).toBe(0);
      expect(first.err).toContain("booting");
      expect(first.emitted[0]?.human).toContain("Started daemon (pid 101");

      vi.mocked(daemonModule.startDaemon).mockResolvedValueOnce({
        status: "already_running",
        pid: 101,
        port: 4001,
        stateDir: "D:\\state",
      } as never);
      const second = makeIo();
      expect(
        await runDirectCommand(
          startParsed,
          "D:\\state",
          second.io,
          {},
          second.emitDirect,
        ),
      ).toBe(0);
      expect(second.emitted[0]?.human).toContain(
        "Daemon is already running (pid 101",
      );
    });

    it("handles daemon stop when not running (human and json) and daemon restart", async () => {
      vi.mocked(daemonModule.stopDaemon).mockResolvedValueOnce({
        stopped: false,
        pid: null,
        stateDir: "D:\\state",
      } as never);
      const jsonRun = makeIo();
      expect(
        await runDirectCommand(
          {
            path: "daemon stop",
            positional: [],
            options: {},
            flags: { json: true },
          } as unknown as Parsed,
          "D:\\state",
          jsonRun.io,
          {},
          jsonRun.emitDirect,
        ),
      ).toBe(1);
      expect(jsonRun.err[0]).toContain("Daemon is not running");
      expect(JSON.parse(jsonRun.out[0] ?? "{}")).toMatchObject({
        stopped: false,
      });

      vi.mocked(daemonModule.stopDaemon).mockResolvedValueOnce({
        stopped: false,
        pid: null,
        stateDir: "D:\\state",
      } as never);
      const humanRun = makeIo();
      expect(
        await runDirectCommand(
          {
            path: "daemon stop",
            positional: [],
            options: {},
            flags: { json: false },
          } as unknown as Parsed,
          "D:\\state",
          humanRun.io,
          {},
          humanRun.emitDirect,
        ),
      ).toBe(1);
      expect(humanRun.out).toEqual([]);

      vi.mocked(daemonModule.stopDaemon).mockResolvedValueOnce({
        stopped: true,
        pid: 111,
        stateDir: "D:\\state",
      } as never);
      vi.mocked(daemonModule.startDaemon).mockImplementationOnce(
        (_dir, _env, onDiagnostic) => {
          onDiagnostic?.("restarting");
          return Promise.resolve({
            status: "started",
            pid: 222,
            port: 4002,
            stateDir: "D:\\state",
          } as never);
        },
      );
      const restartRun = makeIo();
      expect(
        await runDirectCommand(
          {
            path: "daemon restart",
            positional: [],
            options: {},
            flags: { json: false },
          } as unknown as Parsed,
          "D:\\state",
          restartRun.io,
          {},
          restartRun.emitDirect,
        ),
      ).toBe(0);
      expect(restartRun.err).toContain("restarting");
      expect(restartRun.emitted[0]?.human).toContain(
        "Restarted daemon (pid 222",
      );
    });

    it("handles daemon status when stopped, fallback when direct client fails, and numeric memory formatting", async () => {
      vi.mocked(daemonModule.daemonStatus).mockResolvedValueOnce({
        running: false,
        stateDir: "D:\\state",
      } as never);
      const stoppedRun = makeIo();
      const statusParsed = {
        path: "daemon status",
        positional: [],
        options: {},
        flags: { json: false },
      } as unknown as Parsed;
      expect(
        await runDirectCommand(
          statusParsed,
          "D:\\state",
          stoppedRun.io,
          {},
          stoppedRun.emitDirect,
        ),
      ).toBe(1);
      expect(stoppedRun.emitted[0]?.human).toContain("Daemon is not running");

      vi.mocked(daemonModule.daemonStatus).mockResolvedValueOnce({
        running: true,
        pid: 333,
        port: 4003,
        stateDir: "D:\\state",
        startedAt: "2026-12-22T00:00:00Z",
        uptimeMs: 5_000,
        activeSessions: 0,
        totalSessions: 1,
        swarmsCount: 1,
      });
      vi.mocked(daemonClientModule.DaemonClient).mockImplementationOnce(
        function () {
          return {
            daemon: {
              status: vi.fn(() => Promise.reject(new Error("unreachable"))),
            },
          } as never;
        },
      );
      const fallbackRun = makeIo();
      expect(
        await runDirectCommand(
          statusParsed,
          "D:\\state",
          fallbackRun.io,
          {},
          fallbackRun.emitDirect,
        ),
      ).toBe(0);
      expect(fallbackRun.emitted[0]?.human).toContain("Daemon is running");

      vi.mocked(daemonModule.daemonStatus).mockResolvedValueOnce({
        running: true,
        pid: 444,
        port: 4004,
        stateDir: "D:\\state",
        startedAt: "2026-12-22T00:00:00Z",
        uptimeMs: 20_000,
        activeSessions: 1,
        totalSessions: 2,
        swarmsCount: 1,
      });
      vi.mocked(daemonClientModule.DaemonClient).mockImplementationOnce(
        function () {
          return {
            daemon: {
              status: vi.fn(() =>
                Promise.resolve({
                  activeSlots: 1,
                  maxSessions: 4,
                  managementSlotInUse: false,
                  tierCounts: {
                    foreground: 1,
                    backgroundRetained: 2,
                    backgroundReclaimable: 3,
                  },
                  memoryPressure: {
                    state: "normal",
                    managedSessionsMemoryBytes: 10 * 1024 * 1024,
                    daemonRssBytes: 20 * 1024 * 1024,
                    unknownMemorySessions: 0,
                  },
                }),
              ),
            },
          } as never;
        },
      );
      const numericRun = makeIo();
      expect(
        await runDirectCommand(
          statusParsed,
          "D:\\state",
          numericRun.io,
          {},
          numericRun.emitDirect,
        ),
      ).toBe(0);
      const rendered = numericRun.emitted[0]?.human ?? "";
      expect(rendered).toContain("Slots: 1/4");
      expect(rendered).not.toContain("management slot");
      expect(rendered).toContain(
        "background_retained=2, background_reclaimable=3",
      );
      expect(rendered).toContain("managed=10.0 MiB, daemonRss=20.0 MiB)");
    });

    it("rejects local Swarm for Hub admin commands and falls through for non-local CAR or non-direct commands", async () => {
      const run = makeIo();
      await expect(
        runDirectCommand(
          {
            path: "swarm member set",
            positional: [],
            options: {},
            flags: { swarm: "local" },
          } as unknown as Parsed,
          "D:\\state",
          run.io,
          {},
          run.emitDirect,
        ),
      ).rejects.toThrow(/Local Swarm does not support/);

      expect(
        await runDirectCommand(
          {
            path: "bundle inspect",
            positional: ["nonexistent-local-file.car"],
            options: {},
            flags: {},
          } as unknown as Parsed,
          "D:\\state",
          run.io,
          {},
          run.emitDirect,
        ),
      ).toBeUndefined();

      expect(
        await runDirectCommand(
          {
            path: "fs ls",
            positional: [],
            options: {},
            flags: {},
          } as unknown as Parsed,
          "D:\\state",
          run.io,
          {},
          run.emitDirect,
        ),
      ).toBeUndefined();
    });

    it("covers doctor ready and not-ready exit codes and callbacks", async () => {
      vi.mocked(doctorModule.doctorDevice).mockImplementationOnce(
        async (_stateDir, _env, options) => {
          options.diagnostic?.("checking", false);
          await options.confirm("proceed?", options.signal);
          return { ready: true } as never;
        },
      );
      const okRun = makeIo();
      expect(
        await runDirectCommand(
          {
            path: "doctor",
            positional: [],
            options: { fix: true, yes: true },
            flags: {},
          } as unknown as Parsed,
          "D:\\state",
          okRun.io,
          {},
          okRun.emitDirect,
        ),
      ).toBe(0);
      expect(okRun.err).toContain("checking");

      vi.mocked(doctorModule.doctorDevice).mockResolvedValueOnce({
        ready: false,
      } as never);
      const failRun = makeIo();
      expect(
        await runDirectCommand(
          {
            path: "doctor",
            positional: [],
            options: {},
            flags: {},
          } as unknown as Parsed,
          "D:\\state",
          failRun.io,
          {},
          failRun.emitDirect,
        ),
      ).toBe(1);
    });

    it("covers stateless bundle assemble and bundle build --no-import branches", async () => {
      vi.mocked(assemblyModule.assembleBundle).mockImplementationOnce(
        (_src, opts) => {
          opts?.diagnostic?.("assembling");
          return Promise.resolve({
            cid: "bafy-cid",
            schemaCid: "bafy-schema",
            output: "out.car",
            validation: { status: "passed" },
          } as never);
        },
      );
      const assembleRun = makeIo();
      expect(
        await runDirectCommand(
          {
            path: "bundle assemble",
            positional: [],
            options: {
              "no-import": true,
              output: "custom.car",
              replace: true,
            },
            flags: {},
          } as unknown as Parsed,
          "D:\\nonexistent-state-dir",
          assembleRun.io,
          {},
          assembleRun.emitDirect,
        ),
      ).toBe(0);
      expect(assembleRun.emitted[0]?.human).toContain(
        "Entry validation: passed",
      );

      vi.mocked(authoringModule.buildBundle).mockResolvedValueOnce({
        cid: "bafy-build",
        schemaCid: "bafy-schema-2",
        output: "built.car",
        validation: null,
      } as never);
      const buildRun = makeIo();
      expect(
        await runDirectCommand(
          {
            path: "bundle build",
            positional: ["./my-bundle"],
            options: { "no-import": true, "schema-only": true },
            flags: {},
          } as unknown as Parsed,
          "D:\\nonexistent-state-dir",
          buildRun.io,
          {},
          buildRun.emitDirect,
        ),
      ).toBe(0);
      expect(buildRun.emitted[0]?.human).toContain(
        "Entry validation: not-applicable",
      );

      vi.mocked(assemblyModule.assembleBundle).mockRejectedValueOnce(
        new Error("assemble boom"),
      );
      const errRun = makeIo();
      await expect(
        runDirectCommand(
          {
            path: "bundle assemble",
            positional: ["./dir"],
            options: { "no-import": true },
            flags: {},
          } as unknown as Parsed,
          "D:\\nonexistent-state-dir",
          errRun.io,
          {},
          errRun.emitDirect,
        ),
      ).rejects.toThrow("assemble boom");
    });

    it("covers stateless local CAR bundle inspect with and without manifest, plus error rethrow", async () => {
      const dir = await mkdtemp(join(tmpdir(), "ipab-direct-car-"));
      const carPath = join(dir, "sample.car");
      await writeFile(carPath, "placeholder");
      try {
        vi.mocked(authoringModule.inspectBundle).mockImplementationOnce(
          (_path, opts) => {
            opts?.diagnostic?.("inspecting");
            return Promise.resolve({
              kind: "bundle",
              manifest: {
                title: "My Bundle",
                entry: "index.json",
                type: ".bundle-type.yaml",
              },
              schemaCid: "bafy-type",
              type: { contentType: "application/json" },
              validation: { storage: "verified", entry: { status: "passed" } },
            } as never);
          },
        );
        const withManifest = makeIo();
        expect(
          await runDirectCommand(
            {
              path: "bundle inspect",
              positional: [carPath],
              options: {},
              flags: {},
            } as unknown as Parsed,
            "D:\\state",
            withManifest.io,
            {},
            withManifest.emitDirect,
          ),
        ).toBe(0);
        expect(withManifest.emitted[0]?.human).toContain("Title: My Bundle");
        expect(withManifest.emitted[0]?.human).toContain(
          "Entry validation: passed",
        );

        vi.mocked(authoringModule.inspectBundle).mockResolvedValueOnce({
          kind: "schema",
          manifest: null,
          schemaCid: "bafy-type-2",
          type: { contentType: "application/json" },
          validation: { storage: "verified", entry: null },
        } as never);
        const noManifest = makeIo();
        expect(
          await runDirectCommand(
            {
              path: "bundle inspect",
              positional: [carPath],
              options: {},
              flags: {},
            } as unknown as Parsed,
            "D:\\state",
            noManifest.io,
            {},
            noManifest.emitDirect,
          ),
        ).toBe(0);
        expect(noManifest.emitted[0]?.human).not.toContain("Title:");
        expect(noManifest.emitted[0]?.human).toContain(
          "Entry validation: not-applicable",
        );

        vi.mocked(authoringModule.inspectBundle).mockRejectedValueOnce(
          new Error("corrupt car"),
        );
        await expect(
          runDirectCommand(
            {
              path: "bundle inspect",
              positional: [carPath],
              options: {},
              flags: {},
            } as unknown as Parsed,
            "D:\\state",
            noManifest.io,
            {},
            noManifest.emitDirect,
          ),
        ).rejects.toThrow("corrupt car");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("delegates Hub admin commands and covers both ephemeral and persistent mcp proxy branches", async () => {
      vi.mocked(hubCliModule.runHubCommand).mockResolvedValueOnce(0);
      const hubRun = makeIo();
      expect(
        await runDirectCommand(
          {
            path: "swarm member list",
            positional: [],
            options: { "hub-url": "https://hub.example" },
            flags: {},
          } as unknown as Parsed,
          "D:\\state",
          hubRun.io,
          {},
          hubRun.emitDirect,
        ),
      ).toBe(0);
      expect(hubCliModule.runHubCommand).toHaveBeenCalledTimes(1);

      const close = vi.fn(() => Promise.resolve());
      vi.mocked(daemonModule.daemonClientEndpoint).mockResolvedValueOnce(null);
      vi.mocked(cliDaemonModule.openCliClient).mockImplementationOnce(
        (_stateDir, _env, _flags, onDiagnostic) => {
          onDiagnostic("opening-ephemeral", false);
          return Promise.resolve({
            client: {
              resolveEndpoint: () =>
                Promise.resolve({ url: "http://127.0.0.1:9999", token: "tok" }),
            },
            close,
          } as never);
        },
      );
      vi.mocked(mcpBridgeModule.runMcpStdioProxy).mockImplementationOnce(
        (opts) => {
          opts.onDiagnostic?.("mcp-ephemeral", false);
          return Promise.resolve();
        },
      );
      const mcpEphemeral = makeIo();
      expect(
        await runDirectCommand(
          {
            path: "mcp",
            positional: [],
            options: {},
            flags: {},
          } as unknown as Parsed,
          "D:\\state",
          mcpEphemeral.io,
          {},
          mcpEphemeral.emitDirect,
        ),
      ).toBe(0);
      expect(close).toHaveBeenCalledTimes(1);
      expect(mcpEphemeral.err).toContain("mcp-ephemeral");

      vi.mocked(daemonModule.daemonClientEndpoint).mockResolvedValueOnce({
        url: "http://127.0.0.1:8888",
        token: "tok2",
      } as never);
      vi.mocked(mcpBridgeModule.runMcpStdioProxy).mockImplementationOnce(
        (opts) => {
          opts.onDiagnostic?.("mcp-persistent", false);
          return Promise.resolve();
        },
      );
      const mcpPersistent = makeIo();
      expect(
        await runDirectCommand(
          {
            path: "mcp",
            positional: [],
            options: {},
            flags: {},
          } as unknown as Parsed,
          "D:\\state",
          mcpPersistent.io,
          {},
          mcpPersistent.emitDirect,
        ),
      ).toBe(0);
      expect(mcpPersistent.err).toContain("mcp-persistent");
    });

    it("handles SIGINT/SIGTERM cancellation in bundle assemble, bundle inspect, and doctor", async () => {
      vi.mocked(assemblyModule.assembleBundle).mockImplementationOnce(() => {
        process.emit("SIGINT");
        return Promise.reject(new Error("aborted"));
      });
      const sigIntAssemble = makeIo();
      expect(
        await runDirectCommand(
          {
            path: "bundle assemble",
            positional: ["./dir"],
            options: { "no-import": true },
            flags: {},
          } as unknown as Parsed,
          "D:\\nonexistent-state-dir",
          sigIntAssemble.io,
          {},
          sigIntAssemble.emitDirect,
        ),
      ).toBe(130);

      vi.mocked(assemblyModule.assembleBundle).mockImplementationOnce(() => {
        process.emit("SIGTERM");
        return Promise.reject(new Error("terminated"));
      });
      const sigTermAssemble = makeIo();
      expect(
        await runDirectCommand(
          {
            path: "bundle assemble",
            positional: ["./dir"],
            options: { "no-import": true },
            flags: {},
          } as unknown as Parsed,
          "D:\\nonexistent-state-dir",
          sigTermAssemble.io,
          {},
          sigTermAssemble.emitDirect,
        ),
      ).toBe(143);

      const dir = await mkdtemp(join(tmpdir(), "ipab-direct-sig-"));
      const carPath = join(dir, "sig.car");
      await writeFile(carPath, "placeholder");
      try {
        vi.mocked(authoringModule.inspectBundle).mockImplementationOnce(() => {
          process.emit("SIGINT");
          return Promise.reject(new Error("aborted"));
        });
        const sigIntInspect = makeIo();
        expect(
          await runDirectCommand(
            {
              path: "bundle inspect",
              positional: [carPath],
              options: {},
              flags: {},
            } as unknown as Parsed,
            "D:\\state",
            sigIntInspect.io,
            {},
            sigIntInspect.emitDirect,
          ),
        ).toBe(130);

        vi.mocked(authoringModule.inspectBundle).mockImplementationOnce(() => {
          process.emit("SIGTERM");
          return Promise.reject(new Error("terminated"));
        });
        const sigTermInspect = makeIo();
        expect(
          await runDirectCommand(
            {
              path: "bundle inspect",
              positional: [carPath],
              options: {},
              flags: {},
            } as unknown as Parsed,
            "D:\\state",
            sigTermInspect.io,
            {},
            sigTermInspect.emitDirect,
          ),
        ).toBe(143);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("covers daemon run log stream, shutdown controller signal routing, and fatal log branches", async () => {
      const dir = await mkdtemp(join(tmpdir(), "ipab-daemon-run-"));
      const stateDir = join(dir, "state");
      const logFile = join(dir, "daemon.log");
      try {
        vi.mocked(daemonBootstrapModule.swarmDaemon).mockImplementationOnce(
          (ctx) => {
            ctx.diagnostic?.("boot ok");
            const stop = vi.fn();
            ctx.onShutdownController?.({
              requestShutdown: () =>
                Promise.resolve({ accepted: true } as never),
              stop,
            });
            process.emit("SIGINT");
            ctx.onShutdownController?.(null);
            return Promise.resolve();
          },
        );
        const okRun = makeIo();
        expect(
          await runDirectCommand(
            {
              path: "daemon run",
              positional: [],
              options: {},
              flags: {},
            } as unknown as Parsed,
            stateDir,
            okRun.io,
            { IPAB_DAEMON_LOG_FILE: logFile },
            okRun.emitDirect,
          ),
        ).toBe(0);
        expect(await readFile(logFile, "utf8")).toContain("boot ok");

        vi.mocked(daemonBootstrapModule.swarmDaemon).mockRejectedValueOnce(
          new Error("fatal daemon crash"),
        );
        const failRun = makeIo();
        await expect(
          runDirectCommand(
            {
              path: "daemon run",
              positional: [],
              options: {},
              flags: {},
            } as unknown as Parsed,
            stateDir,
            failRun.io,
            { IPAB_DAEMON_LOG_FILE: logFile },
            failRun.emitDirect,
          ),
        ).rejects.toThrow("fatal daemon crash");
        expect(await readFile(logFile, "utf8")).toContain(
          "Fatal: fatal daemon crash",
        );
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    it("covers cli/format helper edge branches (closeStore, printable, runTime, runDuration, formatSearchResults, help)", async () => {
      expect(printable("a\x00\x7fb")).toBe("a\\u0000\x7fb");
      expect(() => help("unknown-command-xyz")).toThrow(/Unknown command/);
      expect(formatSearchResults([])).toBe("No matching Names.");
      expect(
        formatSearchResults([
          {
            swarm: "https://hub.example",
            name: "doc",
            targetCid: "bafy-doc",
          } as never,
        ]),
      ).toContain("bafy-doc");
      expect(() => runTime("not-a-date", "start")).toThrow(
        /invalid start time/,
      );
      expect(() =>
        runDuration({ startedAt: "bad", endedAt: "2026-12-22T00:00:00Z" }),
      ).toThrow(/invalid start time/);
      expect(() =>
        runDuration({
          startedAt: "2026-12-23T00:00:00Z",
          endedAt: "2026-12-22T00:00:00Z",
        }),
      ).toThrow(/invalid duration/);

      const failingStore = {
        close: () => Promise.reject(new Error("close failed")),
      } as never;
      await expect(closeStore(failingStore, undefined)).rejects.toMatchObject({
        exitCode: 1,
        code: "CLEANUP_FAILED",
      });
      await expect(closeStore(failingStore, 42)).rejects.toMatchObject({
        exitCode: 42,
        code: "CLEANUP_FAILED",
      });
    });
  },
);
