import type { ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import type * as DaemonModule from "../src/daemon.js";

const daemonHooks = vi.hoisted(() => ({
  serveDaemonOverride: null as typeof DaemonModule.serveDaemon | null,
  ensureDaemonOverride: null as typeof DaemonModule.ensureDaemon | null,
}));

vi.mock("../src/daemon.js", async (importOriginal) => {
  const actual = await importOriginal<typeof DaemonModule>();
  return {
    ...actual,
    serveDaemon: (...args: Parameters<typeof DaemonModule.serveDaemon>) =>
      daemonHooks.serveDaemonOverride
        ? daemonHooks.serveDaemonOverride(...args)
        : actual.serveDaemon(...args),
    ensureDaemon: (...args: Parameters<typeof DaemonModule.ensureDaemon>) =>
      daemonHooks.ensureDaemonOverride
        ? daemonHooks.ensureDaemonOverride(...args)
        : actual.ensureDaemon(...args),
  };
});

import {
  DEFAULT_CLI_SESSION_HEARTBEAT_MS,
  DEFAULT_MANAGED_APP_GRACE_MS,
  MAX_OPEN_DESCRIPTOR_LINE_BYTES,
  openCliClient,
  resolveLocalPathIfPresent,
  resolveOpenOrExecTarget,
  resolveSwarmFromList,
  runPreparedApp,
  startManagedPreparedApp,
} from "../src/cli-daemon.js";
import { LOCAL_SWARM_URL } from "../src/config.js";
import { serveDaemon } from "../src/daemon.js";
import { DaemonService } from "../src/daemon-api.js";
import type { DaemonClient, PreparedRun } from "../src/daemon-client.js";
import { DaemonMcpServer } from "../src/daemon-mcp.js";
import { HostError } from "../src/host-error.js";
import { State } from "../src/state.js";
import { IPAB_CHANNEL_PRE_LISTENER_BUFFER } from "@ipab/app-protocol/protocol";

const SAMPLE_CID =
  "bafkreihdwdcefgh4dqkjv67uzcmw7ojee6xedzdetojuzjevtenxquvyku";
const SAMPLE_APP_CID =
  "bafkreigh2akiscaildcqabsyg3dfr6chu3fgpregiymsck7e7aqa4s52zy";
const VALID_SWARM_URL =
  "https://example.com/v1/0123456789abcdef/fedcba9876543210";

const VALID_DESCRIPTOR = {
  version: 1 as const,
  appCid: SAMPLE_APP_CID,
  bundleCid: SAMPLE_CID,
  interfaces: {
    mcp: {
      transport: "streamable-http" as const,
      url: "http://127.0.0.1:43210/mcp",
    },
    web: {
      url: "http://127.0.0.1:43210/",
    },
  },
};

function makePreparedRun(overrides: Partial<PreparedRun> = {}): PreparedRun {
  return {
    runId: `run-${randomUUID()}`,
    origin: "open",
    appCid: SAMPLE_APP_CID,
    entryPath: "/fake/app.cjs",
    argv: [SAMPLE_CID],
    targetCid: SAMPLE_CID,
    supportedSchemas: [],
    logConfig: { enabled: false },
    ...overrides,
  };
}

interface FakeChild extends EventEmitter {
  stdout: PassThrough;
  stderr: PassThrough;
  connected: boolean;
  exitCode: number | null;
  signalCode: NodeJS.Signals | null;
  pid: number;
  killedSignals: Array<NodeJS.Signals | number | undefined>;
  sentFrames: unknown[];
  sendError: Error | null;
  autoCloseOnSignal: boolean;
  send(frame: unknown, callback?: (error: Error | null) => void): boolean;
  kill(signal?: NodeJS.Signals | number): boolean;
  emitClose(code: number | null, signal: NodeJS.Signals | null): void;
}

function createFakeChild(options?: {
  autoCloseOnSignal?: boolean;
  sendError?: Error | null;
}): FakeChild {
  const emitter = new EventEmitter() as FakeChild;
  emitter.stdout = new PassThrough();
  emitter.stderr = new PassThrough();
  emitter.connected = true;
  emitter.exitCode = null;
  emitter.signalCode = null;
  emitter.pid = 42424;
  emitter.killedSignals = [];
  emitter.sentFrames = [];
  emitter.sendError = options?.sendError ?? null;
  emitter.autoCloseOnSignal = options?.autoCloseOnSignal ?? true;
  emitter.send = (frame, callback) => {
    emitter.sentFrames.push(frame);
    if (callback) {
      queueMicrotask(() => {
        callback(emitter.sendError);
      });
    }
    return true;
  };
  emitter.kill = (signal) => {
    emitter.killedSignals.push(signal);
    if (emitter.autoCloseOnSignal) {
      const sig = typeof signal === "string" ? signal : "SIGTERM";
      emitter.emitClose(null, sig);
    }
    return true;
  };
  emitter.emitClose = (code, signal) => {
    if (emitter.exitCode !== null || emitter.signalCode !== null) return;
    emitter.exitCode = code;
    emitter.signalCode = signal;
    emitter.connected = false;
    emitter.stdout.end();
    emitter.stderr.end();
    queueMicrotask(() => {
      emitter.emit("close", code, signal);
    });
  };
  return emitter;
}

function createCollectorStream(): {
  stream: Writable;
  text: () => string;
} {
  const chunks: string[] = [];
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      chunks.push(
        typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"),
      );
      callback();
    },
  });
  return {
    stream,
    text: () => chunks.join(""),
  };
}

function createMockDaemonClient() {
  const ipcMock = vi.fn(
    (
      _runId: string,
      operation: string,
      _args?: unknown,
      _opts?: { signal?: AbortSignal },
    ): Promise<unknown> => {
      void _args;
      void _opts;
      if (operation === "handshake") {
        return Promise.resolve({
          abiVersion: 1,
          appCid: SAMPLE_APP_CID,
          capabilities: [
            "vfs",
            "output",
            "open-session",
            "raw-block",
            "channels",
          ],
        });
      }
      if (operation === "identity") return Promise.resolve(SAMPLE_APP_CID);
      return Promise.resolve({ ok: true, operation });
    },
  );
  const finishMock = vi.fn(
    (
      _runId: string,
      body: { code: number | null; signal: NodeJS.Signals | null },
      opts?: { onDiagnostic?: (text: string, progress?: boolean) => void },
    ): Promise<{
      exitCode: number;
      record: {
        status: "completed" | "succeeded" | "failed" | "cancelled";
        outputCid: string | null;
        error?: { message?: string };
      };
    }> => {
      opts?.onDiagnostic?.("finishing run");
      return Promise.resolve({
        exitCode: body.code ?? 0,
        record: {
          status: "completed",
          outputCid: SAMPLE_CID,
        },
      });
    },
  );
  const cancelMock = vi.fn(
    (_runId: string, body: { exitCode: number; reason: string }) =>
      Promise.resolve({
        exitCode: body.exitCode,
      }),
  );
  const registerMock = vi.fn(() =>
    Promise.resolve({
      sessionId: "sess-1",
    }),
  );
  const heartbeatMock = vi.fn(
    (
      _id: string,
      _params?: { readonly shutdownAck?: unknown },
    ): Promise<{
      readonly ok?: boolean;
      readonly status?: string;
      readonly closeRequest: {
        readonly requestId: string;
        readonly reason: string;
        readonly graceMs: number;
        readonly requestedAt: string;
      } | null;
      readonly cancelRequestId?: string | null;
    }> => {
      void _id;
      void _params;
      return Promise.resolve({
        closeRequest: null,
      });
    },
  );
  const unregisterMock = vi.fn(() => Promise.resolve({}));
  const channelOpenMock = vi
    .fn<DaemonClient["runs"]["channelOpen"]>()
    .mockResolvedValue({
      channelId: "ch-1",
      maxFrameBytes: 65536,
      sessionId: "sess-1",
      browserHostPath: "/ui/sessions/sess-1?token=ui-token",
    });
  const closeStreamMock = vi.fn();
  const channelStreamMock = vi
    .fn<DaemonClient["runs"]["channelStream"]>()
    .mockResolvedValue({ close: closeStreamMock, done: Promise.resolve() });
  const channelMessageMock = vi
    .fn<DaemonClient["runs"]["channelMessage"]>()
    .mockResolvedValue({ ok: true });
  const channelCloseMock = vi
    .fn<DaemonClient["runs"]["channelClose"]>()
    .mockResolvedValue({ ok: true });
  const resolveEndpointMock = vi
    .fn<DaemonClient["resolveEndpoint"]>()
    .mockResolvedValue({
      port: 43210,
      token: "daemon-token",
      pid: process.pid,
      stateDir: "/unused",
      url: "http://127.0.0.1:43210",
    });

  const client = {
    resolveEndpoint: resolveEndpointMock,
    runs: {
      ipc: ipcMock,
      finish: finishMock,
      cancel: cancelMock,
      channelOpen: channelOpenMock,
      channelStream: channelStreamMock,
      channelMessage: channelMessageMock,
      channelClose: channelCloseMock,
    },
    sessions: {
      register: registerMock,
      heartbeat: heartbeatMock,
      unregister: unregisterMock,
    },
  } as unknown as DaemonClient;

  return {
    client,
    ipcMock,
    finishMock,
    cancelMock,
    registerMock,
    heartbeatMock,
    unregisterMock,
    channelOpenMock,
    channelStreamMock,
    channelMessageMock,
    channelCloseMock,
    closeStreamMock,
  };
}

const cleanupDirs: string[] = [];

async function makeTempDir(prefix: string): Promise<string> {
  const dir = resolve(".test-work", `${prefix}-${randomUUID()}`);
  await mkdir(dir, { recursive: true });
  cleanupDirs.push(dir);
  return dir;
}

afterEach(async () => {
  daemonHooks.serveDaemonOverride = null;
  daemonHooks.ensureDaemonOverride = null;
  vi.restoreAllMocks();
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("resolveLocalPathIfPresent", { tags: ["unit"] }, () => {
  it("returns name references, builtin prefixes, and valid CIDs unchanged", async () => {
    expect(await resolveLocalPathIfPresent("ipab://local/notes/a")).toBe(
      "ipab://local/notes/a",
    );
    expect(await resolveLocalPathIfPresent("builtin://console")).toBe(
      "builtin://console",
    );
    await expect(resolveLocalPathIfPresent("builtin:markdown")).rejects.toThrow(
      "Invalid builtin URI",
    );
    expect(await resolveLocalPathIfPresent(SAMPLE_CID)).toBe(SAMPLE_CID);
  });

  it("resolves .car paths, relative prefixes, dot paths, and absolute paths", async () => {
    expect(await resolveLocalPathIfPresent("sample.CAR")).toBe(
      resolve("sample.CAR"),
    );
    expect(await resolveLocalPathIfPresent("./foo")).toBe(resolve("./foo"));
    expect(await resolveLocalPathIfPresent("../bar")).toBe(resolve("../bar"));
    expect(await resolveLocalPathIfPresent(".\\baz")).toBe(resolve(".\\baz"));
    expect(await resolveLocalPathIfPresent("..\\qux")).toBe(resolve("..\\qux"));
    expect(await resolveLocalPathIfPresent(".")).toBe(resolve("."));
    expect(await resolveLocalPathIfPresent("..")).toBe(resolve(".."));
    const abs = resolve("package.json");
    expect(await resolveLocalPathIfPresent(abs)).toBe(abs);
  });

  it("resolves bare existing files and preserves nonexistent bare inputs", async () => {
    expect(await resolveLocalPathIfPresent("package.json")).toBe(
      resolve("package.json"),
    );
    const missing = `definitely-missing-${randomUUID()}`;
    expect(await resolveLocalPathIfPresent(missing)).toBe(missing);
  });
});

describe("resolveSwarmFromList", { tags: ["unit"] }, () => {
  const swarms = [
    {
      cid: VALID_SWARM_URL,
      alias: "team",
      createdAt: "2026-01-01T00:00:00.000Z",
    },
  ];

  it("resolves local, alias, exact cid, and valid swarm URLs", () => {
    expect(resolveSwarmFromList(swarms, LOCAL_SWARM_URL)).toBe(LOCAL_SWARM_URL);
    expect(resolveSwarmFromList(swarms, "team")).toBe(VALID_SWARM_URL);
    expect(resolveSwarmFromList(swarms, VALID_SWARM_URL)).toBe(VALID_SWARM_URL);

    const otherUrl =
      "https://other.example.com/v1/aaaaaaaaaaaaaaaa/bbbbbbbbbbbbbbbb";
    expect(resolveSwarmFromList(swarms, otherUrl)).toBe(otherUrl);
  });

  it("rejects empty and unknown swarm references with HostError", () => {
    expect(() => resolveSwarmFromList(swarms, "   ")).toThrowError(HostError);
    try {
      resolveSwarmFromList(swarms, "");
    } catch (error) {
      expect(error).toBeInstanceOf(HostError);
      expect((error as HostError).exitCode).toBe(2);
    }

    expect(() => resolveSwarmFromList(swarms, "unknown-swarm")).toThrow(
      /Unknown Swarm "unknown-swarm"/,
    );
  });
});

describe("openCliClient", { tags: ["unit"] }, () => {
  it("reuses an existing published daemon endpoint when available", async () => {
    const stateDir = await makeTempDir("cli-daemon-existing");
    const closeServer = await serveDaemon(stateDir, {
      port: 0,
      publishEndpoint: true,
      apiHandler: (req, res) => {
        if (req.method === "GET" && req.url === "/v1/ping") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ pong: true }));
          return true;
        }
        return false;
      },
    });
    try {
      const handle = await openCliClient(
        stateDir,
        process.env,
        { json: false, stateDir },
        () => {},
      );
      try {
        expect(await handle.client.request("GET", "/v1/ping")).toEqual({
          pong: true,
        });
      } finally {
        await handle.close();
      }
    } finally {
      await closeServer();
    }
  });

  it("opens a lightweight ephemeral daemon serving /v1/swarms, /v1/host/config, and 404 for unknown routes", async () => {
    const root = await makeTempDir("cli-daemon-lightweight");
    const stateDir = join(root, "state");
    const seedState = new State(stateDir, [], process.env);
    seedState.setConfig("swarm.default", LOCAL_SWARM_URL);
    seedState.close();

    const handle = await openCliClient(
      stateDir,
      {
        ...process.env,
        IPAB_DAEMON_AUTOSTART: "0",
        IPAB_STORE_GATEWAY: "https://gw.example.com",
      },
      { json: false, stateDir },
      () => {},
      { lightweight: true },
    );
    try {
      const swarms = await handle.client.request<{
        swarms: Array<{ cid: string; local?: boolean }>;
      }>("GET", "/v1/swarms");
      expect(swarms.swarms.some((s) => s.cid === LOCAL_SWARM_URL)).toBe(true);

      const cfg = await handle.client.request<{
        items: unknown[];
        stateDir: string;
      }>("GET", "/v1/host/config");
      expect(cfg.stateDir).toBe(stateDir);
      expect(Array.isArray(cfg.items)).toBe(true);

      await expect(
        handle.client.request("GET", "/v1/not-found"),
      ).rejects.toThrow();
    } finally {
      await handle.close();
    }
  });

  it("opens a full ephemeral daemon and wires idle check, abort, and close cleanly", async () => {
    const root = await makeTempDir("cli-daemon-full");
    const stateDir = join(root, "state");
    const handle = await openCliClient(
      stateDir,
      {
        ...process.env,
        IPAB_DAEMON_AUTOSTART: "0",
        IPAB_DAEMON_IDLE_TIMEOUT_MS: "25",
      },
      { json: false, stateDir },
      () => {},
    );
    try {
      const health = await handle.client.request<{ api: string }>(
        "GET",
        "/health",
      );
      expect(health.api).toBe("v1");

      // Wait briefly so the idle timer exercises hasActiveWork().
      await new Promise((r) => setTimeout(r, 45));

      // Trigger onAbortRequest by aborting an in-flight request after resolveEndpoint().
      const controller = new AbortController();
      const abortedReq = handle.client.request("GET", "/health", undefined, {
        signal: controller.signal,
      });
      queueMicrotask(() => {
        controller.abort(new Error("abort test"));
      });
      await expect(abortedReq).rejects.toThrow();
    } finally {
      await handle.close();
    }
  });

  it("promotes ephemeral daemon to persistent daemon on close and swallows mcp close errors", async () => {
    const root1 = await makeTempDir("cli-daemon-promote");
    const stateDir1 = join(root1, "state");
    const diagnostics: string[] = [];

    const origCreate = DaemonService.create.bind(DaemonService);
    vi.spyOn(DaemonService, "create").mockImplementation(async (opts) => {
      await opts.ensureDaemon?.();
      return origCreate(opts);
    });
    vi.spyOn(DaemonMcpServer.prototype, "close").mockRejectedValueOnce(
      new Error("mcp close err"),
    );
    daemonHooks.ensureDaemonOverride = (_dir, _env, onDiag) => {
      onDiag?.("promoted daemon");
      return Promise.resolve();
    };

    const handle = await openCliClient(
      stateDir1,
      { ...process.env, IPAB_DAEMON_AUTOSTART: "0" },
      { json: false, stateDir: stateDir1 },
      (text) => diagnostics.push(text),
    );
    await handle.close();
    expect(diagnostics).toContain("promoted daemon");
  });

  it("cleans up mcpServer and service on full ephemeral daemon startup failure", async () => {
    const root2 = await makeTempDir("cli-daemon-fail-full");
    const stateDir2 = join(root2, "state");
    daemonHooks.serveDaemonOverride = () =>
      Promise.reject(new Error("serve failed"));
    vi.spyOn(DaemonMcpServer.prototype, "close").mockRejectedValueOnce(
      new Error("mcp cleanup err"),
    );
    vi.spyOn(DaemonService.prototype, "close").mockRejectedValueOnce(
      new Error("service cleanup err"),
    );
    await expect(
      openCliClient(
        stateDir2,
        { ...process.env, IPAB_DAEMON_AUTOSTART: "0" },
        { json: false, stateDir: stateDir2 },
        () => {},
      ),
    ).rejects.toThrow("serve failed");
  });

  it("cleans up state on lightweight ephemeral daemon startup failure", async () => {
    const root3 = await makeTempDir("cli-daemon-fail-lw");
    const stateDir3 = join(root3, "state");
    daemonHooks.serveDaemonOverride = () =>
      Promise.reject(new Error("serve failed"));
    await expect(
      openCliClient(
        stateDir3,
        { ...process.env, IPAB_DAEMON_AUTOSTART: "0" },
        { json: false, stateDir: stateDir3 },
        () => {},
        { lightweight: true },
      ),
    ).rejects.toThrow("serve failed");
  });

  it("returns an autoStart DaemonClient when IPAB_DAEMON_AUTOSTART=1 and no daemon is running", async () => {
    const stateDir = await makeTempDir("cli-daemon-autostart");
    const handle = await openCliClient(
      stateDir,
      { ...process.env, IPAB_DAEMON_AUTOSTART: "1" },
      { json: false, stateDir },
      () => {},
    );
    expect(handle.client).toBeDefined();
    await handle.close();
  });
});

describe("startManagedPreparedApp", { tags: ["unit"] }, () => {
  it("exports expected constants and manages argv --no-open branches", async () => {
    expect(DEFAULT_CLI_SESSION_HEARTBEAT_MS).toBe(500);
    expect(MAX_OPEN_DESCRIPTOR_LINE_BYTES).toBe(64 * 1024);
    expect(DEFAULT_MANAGED_APP_GRACE_MS).toBe(2000);

    const mock = createMockDaemonClient();
    const seenArgs: string[][] = [];

    const cases: Array<{
      argv: string[];
      openBrowser?: boolean;
      expectNoOpen: number;
    }> = [
      { argv: [SAMPLE_CID], openBrowser: false, expectNoOpen: 1 },
      { argv: [SAMPLE_CID, "--no-open"], openBrowser: false, expectNoOpen: 1 },
      { argv: [SAMPLE_CID], openBrowser: true, expectNoOpen: 0 },
    ];

    for (const testCase of cases) {
      const child = createFakeChild();
      const stderr = createCollectorStream();
      const managed = startManagedPreparedApp(
        mock.client,
        makePreparedRun({ argv: testCase.argv }),
        {
          sessionId: "sess-argv",
          ...(testCase.openBrowser !== undefined
            ? { openBrowser: testCase.openBrowser }
            : {}),
          stderr: stderr.stream,
          spawnChild: (_cmd, args) => {
            seenArgs.push([...args]);
            return child as unknown as ChildProcess;
          },
        },
      );
      child.stdout.write(`${JSON.stringify(VALID_DESCRIPTOR)}\n`);
      await expect(managed.ready).resolves.toEqual(VALID_DESCRIPTOR);
      child.emitClose(0, null);
      const exited = await managed.exited;
      expect(exited.exitCode).toBe(0);
      expect(exited.cancelled).toBe(false);
    }

    expect(seenArgs[0]!.filter((arg) => arg === "--no-open").length).toBe(1);
    expect(seenArgs[1]!.filter((arg) => arg === "--no-open").length).toBe(1);
    expect(seenArgs[2]!.filter((arg) => arg === "--no-open").length).toBe(0);
  });

  it("parses multi-chunk descriptor with CRLF, forwards remainder stdout and stderr with prefix, and flushes on end", async () => {
    const mock = createMockDaemonClient();
    const child = createFakeChild();
    const stderr = createCollectorStream();

    const managed = startManagedPreparedApp(mock.client, makePreparedRun(), {
      sessionId: "s-1",
      stderr: stderr.stream,
      spawnChild: () => child as unknown as ChildProcess,
    });

    const jsonLine = JSON.stringify(VALID_DESCRIPTOR);
    const half = Math.floor(jsonLine.length / 2);
    child.stdout.write(jsonLine.slice(0, half));
    child.stdout.write(
      `${jsonLine.slice(half)}\r\nhello stdout\r\npartial-out`,
    );
    child.stdout.write("-tail\nnext-line");
    child.stderr.write("err line 1\r\npartial-err");

    await expect(managed.ready).resolves.toEqual(VALID_DESCRIPTOR);

    child.emitClose(0, null);
    const exited = await managed.exited;
    expect(exited).toEqual({
      code: 0,
      signal: null,
      exitCode: 0,
      cancelled: false,
    });

    const out = stderr.text();
    expect(out).toContain("[ipab-mcp][s-1] hello stdout\n");
    expect(out).toContain("[ipab-mcp][s-1] partial-out-tail\n");
    expect(out).toContain("[ipab-mcp][s-1] next-line\n");
    expect(out).toContain("[ipab-mcp][s-1] err line 1\n");
    expect(out).toContain("[ipab-mcp][s-1] partial-err\n");
    expect(out).toContain("[ipab-mcp][s-1] finishing run\n");
  });

  it("parses descriptor on stdout end without trailing newline", async () => {
    const mock = createMockDaemonClient();
    const child = createFakeChild();
    const stderr = createCollectorStream();

    const managed = startManagedPreparedApp(mock.client, makePreparedRun(), {
      sessionId: "s-eof",
      stderr: stderr.stream,
      spawnChild: () => child as unknown as ChildProcess,
    });

    child.stdout.write(`${JSON.stringify(VALID_DESCRIPTOR)}\r`);
    child.stdout.end();

    await expect(managed.ready).resolves.toEqual(VALID_DESCRIPTOR);
    child.emitClose(0, null);
    await expect(managed.exited).resolves.toMatchObject({ exitCode: 0 });
  });

  it("rejects invalid OpenDescriptor on newline and on EOF", async () => {
    for (const withNewline of [true, false]) {
      const mock = createMockDaemonClient();
      const child = createFakeChild();
      const stderr = createCollectorStream();

      const managed = startManagedPreparedApp(mock.client, makePreparedRun(), {
        sessionId: "s-invalid",
        stderr: stderr.stream,
        spawnChild: () => child as unknown as ChildProcess,
      });

      child.stdout.write(withNewline ? '{"version":999}\n' : "not-json");
      if (!withNewline) child.stdout.end();

      await expect(managed.ready).rejects.toMatchObject({
        code: "INVALID_OPEN_DESCRIPTOR",
      });
      await managed.exited;
      expect(child.killedSignals).toContain("SIGTERM");
    }
  });

  it("rejects oversized OpenDescriptor line before newline and at newline", async () => {
    for (const withNewline of [false, true]) {
      const mock = createMockDaemonClient();
      const child = createFakeChild();
      const stderr = createCollectorStream();

      const managed = startManagedPreparedApp(mock.client, makePreparedRun(), {
        sessionId: "s-big",
        stderr: stderr.stream,
        spawnChild: () => child as unknown as ChildProcess,
      });

      if (!withNewline) {
        child.stdout.write("a".repeat(MAX_OPEN_DESCRIPTOR_LINE_BYTES + 1));
      } else {
        child.stdout.write("a".repeat(MAX_OPEN_DESCRIPTOR_LINE_BYTES - 5));
        child.stdout.write(`${"b".repeat(10)}\n`);
      }

      await expect(managed.ready).rejects.toMatchObject({
        code: "DESCRIPTOR_TOO_LARGE",
      });
      await managed.exited;
    }
  });

  it("handles synchronous spawn failure (Error and non-Error)", async () => {
    for (const thrown of [new Error("spawn boom"), "string boom"]) {
      const mock = createMockDaemonClient();
      const stderr = createCollectorStream();

      const managed = startManagedPreparedApp(mock.client, makePreparedRun(), {
        sessionId: "s-spawn-fail",
        stderr: stderr.stream,
        spawnChild: () => {
          // eslint-disable-next-line @typescript-eslint/only-throw-error
          throw thrown;
        },
      });

      await expect(managed.ready).rejects.toThrow(/boom/);
      await managed.close();
      const exited = await managed.exited;
      expect(exited.code).toBeNull();
      expect(exited.cancelled).toBe(false);
    }
  });

  it("handles early exit before descriptor and child error event", async () => {
    const mock = createMockDaemonClient();
    const child1 = createFakeChild();
    const stderr1 = createCollectorStream();
    const m1 = startManagedPreparedApp(mock.client, makePreparedRun(), {
      sessionId: "s-early",
      stderr: stderr1.stream,
      spawnChild: () => child1 as unknown as ChildProcess,
    });
    child1.emitClose(2, null);
    await expect(m1.ready).rejects.toMatchObject({
      code: "APP_EXITED_EARLY",
    });
    await m1.exited;

    const child2 = createFakeChild();
    const stderr2 = createCollectorStream();
    const m2 = startManagedPreparedApp(mock.client, makePreparedRun(), {
      sessionId: "s-err",
      stderr: stderr2.stream,
      spawnChild: () => child2 as unknown as ChildProcess,
    });
    child2.emit("error", new Error("child crashed"));
    // Second finalize via close should be ignored idempotently.
    child2.emit("close", 1, null);
    await expect(m2.ready).rejects.toThrow("child crashed");
    await m2.exited;
  });

  it("handles IPC success, error, cancel, invalid frame, duplicate id, send error, and post-close frame", async () => {
    const mock = createMockDaemonClient();
    let resolveSlow!: (v: unknown) => void;
    let slowSignal: AbortSignal | undefined;
    mock.ipcMock.mockImplementation(
      (
        _runId: string,
        operation: string,
        _args?: unknown,
        opts?: { signal?: AbortSignal },
      ): Promise<unknown> => {
        if (operation === "ok") return Promise.resolve({ answer: 42 });
        if (operation === "fail") return Promise.reject(new Error("ipc boom"));
        if (operation === "failStr")
          // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
          return Promise.reject("raw-error");
        if (operation === "slow") {
          slowSignal = opts?.signal;
          return new Promise((res) => {
            resolveSlow = res;
          });
        }
        return Promise.resolve(null);
      },
    );

    const child = createFakeChild();
    const stderr = createCollectorStream();
    const managed = startManagedPreparedApp(mock.client, makePreparedRun(), {
      sessionId: "s-ipc",
      stderr: stderr.stream,
      spawnChild: () => child as unknown as ChildProcess,
    });

    child.stdout.write(`${JSON.stringify(VALID_DESCRIPTOR)}\n`);
    await managed.ready;

    child.emit("message", { version: 1, id: 1, operation: "ok", args: null });
    child.emit("message", { version: 1, id: 2, operation: "fail", args: null });
    child.emit("message", {
      version: 1,
      id: 3,
      operation: "failStr",
      args: null,
    });
    child.emit("message", { version: 1, id: 4, operation: "slow", args: null });
    child.emit("message", { version: 1, id: 5, operation: "cancel", args: 4 });

    await vi.waitFor(() => {
      expect(child.sentFrames.length).toBeGreaterThanOrEqual(3);
    });
    expect(slowSignal?.aborted).toBe(true);
    expect(child.sentFrames).toContainEqual({
      version: 1,
      id: 1,
      result: { answer: 42 },
    });
    expect(child.sentFrames).toContainEqual({
      version: 1,
      id: 2,
      error: "ipc boom",
    });
    expect(child.sentFrames).toContainEqual({
      version: 1,
      id: 3,
      error: "raw-error",
    });

    // Duplicate in-flight id triggers termination.
    child.emit("message", { version: 1, id: 4, operation: "ok", args: null });
    resolveSlow("done");
    await managed.exited;
    expect(child.killedSignals).toContain("SIGTERM");
  });

  it("terminates on invalid IPC frame and child.send callback error", async () => {
    const mock1 = createMockDaemonClient();
    const child1 = createFakeChild();
    const m1 = startManagedPreparedApp(mock1.client, makePreparedRun(), {
      sessionId: "s-bad-frame",
      stderr: createCollectorStream().stream,
      spawnChild: () => child1 as unknown as ChildProcess,
    });
    child1.stdout.write(`${JSON.stringify(VALID_DESCRIPTOR)}\n`);
    await m1.ready;
    child1.emit("message", { bad: true });
    await m1.exited;
    expect(child1.killedSignals).toContain("SIGTERM");

    const mock2 = createMockDaemonClient();
    const child2 = createFakeChild({ sendError: new Error("pipe broken") });
    const m2 = startManagedPreparedApp(mock2.client, makePreparedRun(), {
      sessionId: "s-send-err",
      stderr: createCollectorStream().stream,
      spawnChild: () => child2 as unknown as ChildProcess,
    });
    child2.stdout.write(`${JSON.stringify(VALID_DESCRIPTOR)}\n`);
    await m2.ready;
    child2.emit("message", { version: 1, id: 1, operation: "ok", args: null });
    await m2.exited;
    expect(child2.killedSignals).toContain("SIGTERM");
  });

  it("escalates SIGTERM to SIGKILL after graceMs and handles finish failure fallback exit codes", async () => {
    const mock = createMockDaemonClient();
    mock.finishMock.mockRejectedValue(new Error("daemon gone"));

    const child = createFakeChild({ autoCloseOnSignal: false });
    const stderr = createCollectorStream();
    const managed = startManagedPreparedApp(mock.client, makePreparedRun(), {
      sessionId: "s-grace",
      stderr: stderr.stream,
      graceMs: 25,
      spawnChild: () => child as unknown as ChildProcess,
    });

    child.stdout.write(`${JSON.stringify(VALID_DESCRIPTOR)}\n`);
    await managed.ready;

    const closePromise = managed.close({
      cancel: true,
      reason: "User cancelled",
    });

    await vi.waitFor(() => {
      expect(child.killedSignals).toEqual(["SIGTERM", "SIGKILL"]);
    });

    child.emitClose(null, "SIGKILL");
    await closePromise;

    const exited = await managed.exited;
    expect(exited).toEqual({
      code: null,
      signal: "SIGKILL",
      exitCode: 130,
      cancelled: true,
    });
    expect(stderr.text()).toContain("Failed to finish run");
  });

  it("closes gracefully without cancel and falls back to signal/1 exit code on finish failure", async () => {
    const mock = createMockDaemonClient();
    mock.finishMock.mockRejectedValue("finish failed");

    const child = createFakeChild();
    const stderr = createCollectorStream();
    const managed = startManagedPreparedApp(mock.client, makePreparedRun(), {
      sessionId: "s-close-ok",
      stderr: stderr.stream,
      spawnChild: () => child as unknown as ChildProcess,
    });

    child.stdout.write(`${JSON.stringify(VALID_DESCRIPTOR)}\n`);
    await managed.ready;

    await managed.close();
    const exited = await managed.exited;
    expect(exited).toEqual({
      code: null,
      signal: "SIGTERM",
      exitCode: 143,
      cancelled: false,
    });
    expect(stderr.text()).toContain("finish failed");
  });

  it("supports string chunks on stdout/stderr when streams decode as utf8", async () => {
    const mock = createMockDaemonClient();
    const child = createFakeChild();
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    const stderr = createCollectorStream();

    const managed = startManagedPreparedApp(mock.client, makePreparedRun(), {
      sessionId: "s-str",
      stderr: stderr.stream,
      spawnChild: () => child as unknown as ChildProcess,
    });

    child.stdout.write(`${JSON.stringify(VALID_DESCRIPTOR)}\nstr-out\n`);
    child.stderr.write("str-err\n");
    await expect(managed.ready).resolves.toEqual(VALID_DESCRIPTOR);
    child.emitClose(0, null);
    await managed.exited;

    expect(stderr.text()).toContain("[ipab-mcp][s-str] str-out\n");
    expect(stderr.text()).toContain("[ipab-mcp][s-str] str-err\n");
  });

  it("uses default spawnChild, default process.stderr, custom onDiagnostic, default cancel reason, and exitCode=1 fallback", async () => {
    const dir = await makeTempDir("cli-daemon-managed-real");
    const entryPath = join(dir, "app.cjs");
    await writeFile(
      entryPath,
      `process.stdout.write(${JSON.stringify(JSON.stringify(VALID_DESCRIPTOR) + "\n")});
       setInterval(() => {}, 1000);`,
      "utf8",
    );

    const mock = createMockDaemonClient();
    const diag: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);

    const managed = startManagedPreparedApp(
      mock.client,
      makePreparedRun({ entryPath }),
      {
        sessionId: "s-real",
        onDiagnostic: (text) => diag.push(text),
      },
    );

    await expect(managed.ready).resolves.toEqual(VALID_DESCRIPTOR);
    await managed.close({ cancel: true });
    const exited = await managed.exited;
    expect(exited.cancelled).toBe(true);
    expect(diag).toContain("finishing run");

    // Also cover finish failure fallback exitCode = 1 when code=null, signal=null, cancellation=0
    const mock2 = createMockDaemonClient();
    mock2.finishMock.mockRejectedValueOnce(new Error("finish err"));
    const child2 = createFakeChild();
    const m2 = startManagedPreparedApp(mock2.client, makePreparedRun(), {
      sessionId: "s-fallback-1",
      stderr: createCollectorStream().stream,
      spawnChild: () => child2 as unknown as ChildProcess,
    });
    child2.emit("error", new Error("spawn err"));
    await expect(m2.ready).rejects.toThrow("spawn err");
    const ex2 = await m2.exited;
    expect(ex2.exitCode).toBe(1);
  });
});

describe("runPreparedApp", { tags: ["unit"] }, () => {
  async function writeChildScript(code: string): Promise<string> {
    const dir = await makeTempDir("cli-daemon-run");
    const entryPath = join(dir, "app.cjs");
    await writeFile(entryPath, code, "utf8");
    return entryPath;
  }

  it("TC-06: starts the prepared browser only on MCP after an embed-first reservation", async () => {
    const entryPath = await writeChildScript(`
      const assert = require("node:assert/strict");
      (async()=>{
        assert.equal(process.env.IPAB_SESSION_EMBED_ALLOWLIST,undefined);
        const embed=await globalThis.ipab.openChannel("ipab.embed/v1");
        const mcp=await globalThis.ipab.openChannel("ipab.mcp");
        await embed.close();
        await mcp.close();
        process.exit(0);
      })().catch(error=>{console.error(error);process.exit(1);});
    `);
    const mock = createMockDaemonClient();
    mock.channelOpenMock.mockResolvedValueOnce({
      channelId: "ch-embed",
      maxFrameBytes: 65536,
      sessionId: "sess-1",
      browserHostPath: "/must-not-open",
    });
    const openUrl = vi.fn();
    vi.stubEnv("IPAB_SESSION_EMBED_ALLOWLIST", SAMPLE_APP_CID);
    try {
      expect(
        await runPreparedApp(
          mock.client,
          makePreparedRun({ entryPath, origin: "exec" }),
          () => {},
          { openUrl },
        ),
      ).toBe(0);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(mock.channelOpenMock.mock.calls.map((call) => call[1].name)).toEqual(
      ["ipab.embed/v1", "ipab.mcp"],
    );
    expect(openUrl).toHaveBeenCalledExactlyOnceWith(
      "http://127.0.0.1:43210/ui/sessions/sess-1?token=ui-token",
    );
  });

  it.each(["open", "exec"] as const)(
    "bridges %s App channels, routes replies, opens only the Browser Host URL, and closes by IPC",
    async (origin) => {
      const entryPath = await writeChildScript(`
        const assert = require("node:assert/strict");
        (async () => {
          const channel = await globalThis.ipab.openChannel("ipab.mcp", {
            metadata: { title: "Channel App" }
          });
          const payload = { jsonrpc: "2.0", id: 7, method: "fixture" };
          const echoed = new Promise((resolve) => channel.onMessage((message) => {
            assert.deepEqual(message, payload);
            resolve();
          }));
          await channel.send(payload);
          await echoed;
          const closed = new Promise((resolve) => process.on("message", (frame) => {
            if (frame.id !== 900) return;
            assert.equal(frame.result, null);
            resolve();
          }));
          process.send({
            version: 1, id: 900, operation: "channelClose",
            args: { channelId: channel.channelId, reason: "App finished" }
          });
          await closed;
          await channel.close();
          process.exit(0);
        })().catch((error) => { console.error(error); process.exit(1); });
      `);
      const mock = createMockDaemonClient();
      mock.channelMessageMock.mockImplementation(
        (_runId, channelId, payload) => {
          const streamOptions = mock.channelStreamMock.mock.calls[0]?.[2];
          if (!streamOptions) throw new Error("Channel stream not attached");
          streamOptions.onFrame({
            version: 1,
            kind: "channel.message",
            channelId,
            payload,
          });
          return Promise.resolve({ ok: true });
        },
      );
      const openUrl = vi.fn();
      const prepared = makePreparedRun({ entryPath, origin });
      expect(
        await runPreparedApp(mock.client, prepared, () => {}, {
          openUrl,
          openBrowser: origin === "open",
        }),
      ).toBe(0);
      expect(mock.channelOpenMock).toHaveBeenCalledWith(
        prepared.runId,
        expect.objectContaining({
          name: "ipab.mcp",
          metadata: { title: "Channel App" },
          target: SAMPLE_CID,
          readOnly: origin === "exec",
        }),
        expect.anything(),
      );
      expect(mock.channelOpenMock.mock.calls[0]?.[1].pid).toBeGreaterThan(0);
      expect(mock.channelMessageMock).toHaveBeenCalledExactlyOnceWith(
        prepared.runId,
        "ch-1",
        { jsonrpc: "2.0", id: 7, method: "fixture" },
      );
      expect(mock.closeStreamMock).toHaveBeenCalledExactlyOnceWith();
      expect(mock.channelCloseMock).toHaveBeenCalledWith(
        prepared.runId,
        "ch-1",
        "App finished",
        expect.anything(),
      );
      expect(mock.registerMock).not.toHaveBeenCalled();
      expect(mock.unregisterMock).toHaveBeenCalledWith("sess-1", {
        saved: true,
        outputCid: SAMPLE_CID,
        exitCode: 0,
        signal: null,
        cancelled: false,
      });
      if (origin === "open") {
        expect(openUrl).toHaveBeenCalledExactlyOnceWith(
          "http://127.0.0.1:43210/ui/sessions/sess-1?token=ui-token",
        );
      } else {
        expect(openUrl).not.toHaveBeenCalled();
      }
    },
  );

  it("orders immediate stream frames after the open reply and cleans up rejected or abandoned channels", async () => {
    const entryPath = await writeChildScript(`
      const assert = require("node:assert/strict");
      process.channel.ref();
      let opened = false;
      const firstFrame = new Promise((resolve) => process.on("message", (frame) => {
        if (frame.id === 101) opened = true;
        if (frame.kind === "channel.message") {
          assert.equal(opened, true);
          resolve(frame);
        }
      }));
      const rpc = (id, operation, args) => new Promise((resolve) => {
        const listener = (frame) => {
          if (frame.id !== id) return;
          process.off("message", listener);
          resolve(frame);
        };
        process.on("message", listener);
        process.send({ version: 1, id, operation, args });
      });
      (async () => {
        const rejected = await rpc(100, "channelOpen", []);
        assert.equal(rejected.errorCode, "CHANNEL_UNSUPPORTED");
        const result = await rpc(101, "channelOpen", { name: "ipab.mcp", metadata: [] });
        assert.equal(result.result.channelId, "ch-1");
        assert.equal(result.result.sessionId, "sess-1");
        assert.equal((await firstFrame).payload.method, "initialize");
        process.send({ version: 1, kind: "channel.message", channelId: "unknown", payload: {} });
        process.send({ version: 1, kind: "channel.close", channelId: "unknown" });
        assert.equal((await rpc(102, "channelClose", null)).result, null);
        assert.equal((await rpc(103, "channelClose", { channelId: "ch-1" })).result, null);
        await rpc(104, "channelOpen", { name: "ipab.mcp" });
        process.exit(0);
      })().catch((error) => { console.error(error); process.exit(1); });
    `);
    const mock = createMockDaemonClient();
    mock.channelOpenMock.mockRejectedValueOnce(
      new HostError("Channels unavailable", 1, "CHANNEL_UNSUPPORTED"),
    );
    mock.channelOpenMock.mockResolvedValue({
      channelId: "ch-1",
      maxFrameBytes: 65536,
      sessionId: "sess-1",
      browserHostPath: null,
    });
    mock.channelStreamMock.mockImplementation((_runId, channelId, options) => {
      options.onFrame({
        version: 1,
        kind: "channel.message",
        channelId,
        payload: { jsonrpc: "2.0", id: 1, method: "initialize" },
      });
      return Promise.resolve({
        close: mock.closeStreamMock,
        done: Promise.resolve(),
      });
    });
    mock.closeStreamMock.mockImplementation(() => {
      mock.channelStreamMock.mock.calls.at(-1)?.[2].onClose?.();
    });
    mock.channelCloseMock.mockRejectedValueOnce(
      new Error("Already disconnected"),
    );
    const prepared = makePreparedRun({ entryPath, origin: "exec" });
    expect(await runPreparedApp(mock.client, prepared, () => {})).toBe(0);
    expect(mock.channelOpenMock.mock.calls[0]?.[1].name).toBe("");
    expect(mock.channelOpenMock.mock.calls[1]?.[1].metadata).toBeUndefined();
    expect(mock.closeStreamMock).toHaveBeenCalledTimes(2);
    expect(mock.channelCloseMock).toHaveBeenLastCalledWith(
      prepared.runId,
      "ch-1",
      "CLI run ended.",
    );
    expect(mock.registerMock).not.toHaveBeenCalled();
  });

  it("fails explicitly when the Host floods a channel before the open reply", async () => {
    const entryPath = await writeChildScript(`
      globalThis.ipab.openChannel("ipab.mcp").catch(() => {});
    `);
    const mock = createMockDaemonClient();
    mock.channelStreamMock.mockImplementation((_runId, channelId, options) => {
      for (
        let index = 0;
        index <= IPAB_CHANNEL_PRE_LISTENER_BUFFER;
        index += 1
      ) {
        options.onFrame({
          version: 1,
          kind: "channel.message",
          channelId,
          payload: { jsonrpc: "2.0", method: "fixture" },
        });
      }
      return Promise.resolve({
        close: mock.closeStreamMock,
        done: Promise.resolve(),
      });
    });
    mock.finishMock.mockResolvedValue({
      exitCode: 1,
      record: { status: "failed", outputCid: null },
    });
    const prepared = makePreparedRun({ entryPath, origin: "exec" });
    expect(
      await runPreparedApp(mock.client, prepared, () => {}, {
        openBrowser: false,
      }),
    ).toBe(1);
    expect(mock.finishMock).toHaveBeenCalledWith(
      prepared.runId,
      expect.objectContaining({
        fatalError: "Channel pre-open buffer overflow.",
      }),
      expect.anything(),
    );
    expect(mock.closeStreamMock).toHaveBeenCalledExactlyOnceWith();
  });

  it("runs a child app with logs enabled, sniffs OpenDescriptor, runs IPC & cancel, and unregisters on completion", async () => {
    const stateDir = await makeTempDir("cli-daemon-logs");
    const entryPath = await writeChildScript(`
      const desc = ${JSON.stringify(VALID_DESCRIPTOR)};
      process.stdout.write(JSON.stringify(desc).slice(0, 15));
      process.stdout.write(JSON.stringify(desc).slice(15) + "\\r\\nhello-body\\n");
      process.stderr.write("stderr-body\\n");
      (async () => {
        try {
          await globalThis.ipab.inspectBundle("ipab://local/ok");
        } catch {}
        const ac = new AbortController();
        const pending = globalThis.ipab.inspectBundle("ipab://local/slow", { signal: ac.signal });
        setTimeout(() => ac.abort(), 15);
        await pending.catch(() => {});
        try {
          await globalThis.ipab.inspectBundle("ipab://local/fail");
        } catch {}
        process.exit(0);
      })();
    `);

    const mock = createMockDaemonClient();
    mock.ipcMock.mockImplementation(
      (
        _runId: string,
        operation: string,
        args?: unknown,
        opts?: { signal?: AbortSignal },
      ): Promise<unknown> => {
        if (operation === "handshake") {
          return Promise.resolve({
            abiVersion: 1,
            appCid: SAMPLE_APP_CID,
            capabilities: ["vfs", "output", "open-session", "raw-block"],
          });
        }
        if (operation === "identity") return Promise.resolve(SAMPLE_APP_CID);
        const ref = (args as { reference?: string } | undefined)?.reference;
        if (ref === "ipab://local/fail")
          return Promise.reject(new Error("boom"));
        if (ref === "ipab://local/slow") {
          return new Promise((_res, rej) => {
            opts?.signal?.addEventListener("abort", () => {
              rej(new Error("aborted"));
            });
          });
        }
        return Promise.resolve({ cid: SAMPLE_CID });
      },
    );

    const swallowWrite = ((
      _chunk: unknown,
      encodingOrCb?: unknown,
      cb?: unknown,
    ) => {
      const done =
        typeof encodingOrCb === "function"
          ? encodingOrCb
          : typeof cb === "function"
            ? cb
            : undefined;
      if (done) (done as () => void)();
      return true;
    }) as typeof process.stdout.write;
    vi.spyOn(process.stdout, "write").mockImplementation(swallowWrite);
    vi.spyOn(process.stderr, "write").mockImplementation(swallowWrite);
    const diagnostics: string[] = [];

    const code = await runPreparedApp(
      mock.client,
      makePreparedRun({
        entryPath,
        origin: "open",
        logConfig: { enabled: true, stateDir, runId: "run-log-1" },
      }),
      (text) => diagnostics.push(text),
      { heartbeatIntervalMs: 25, target: "ipab://local/target" },
    );

    expect(code).toBe(0);
    expect(diagnostics).toContain("Starting App...");
    expect(mock.registerMock).toHaveBeenCalledTimes(1);
    expect(mock.unregisterMock).toHaveBeenCalledWith("sess-1", {
      saved: true,
      outputCid: SAMPLE_CID,
      exitCode: 0,
      signal: null,
      cancelled: false,
    });
    expect(mock.finishMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ code: 0, logComplete: true }),
      expect.any(Object),
    );
  });

  it("TC-06 & TC-22: forwards heartbeat closeRequest as ShutdownRequestFrame, relays shutdownAck and cancelRequestId, and passes authoritative exit evidence", async () => {
    const entryPath = await writeChildScript(`
      const timer = setInterval(() => {}, 1000);
      globalThis.ipab.onShutdownRequest((req) => {
        if (req.requestId === "req-reject") {
          return { accepted: false, code: "BUSY", reason: "compiling" };
        }
        if (req.requestId === "req-cancel") {
          return new Promise((resolve) => {
            req.signal.addEventListener("abort", () => {
              // Stale responses after cancel must be ignored cleanly by CLI dispatcher
              process.send({
                version: 1,
                kind: "lifecycle.shutdown.response",
                requestId: "req-cancel",
                decision: "accepted",
              });
              process.send({
                version: 1,
                kind: "lifecycle.shutdown.response",
                requestId: "req-unknown",
                decision: "accepted",
              });
              resolve({ accepted: false, reason: "aborted" });
            }, { once: true });
          });
        }
        if (req.requestId === "req-accept") {
          return {
            accepted: true,
            finalize: () => {
              clearInterval(timer);
            },
          };
        }
      });
      process.stdout.write(${JSON.stringify(JSON.stringify(VALID_DESCRIPTOR) + "\n")});
    `);

    const mock = createMockDaemonClient();
    const acks: unknown[] = [];
    let pollStep = 0;
    mock.heartbeatMock.mockImplementation(
      (_id: string, params?: { shutdownAck?: unknown }) => {
        if (params?.shutdownAck) {
          acks.push(params.shutdownAck);
          return Promise.resolve({
            ok: true,
            status: "active",
            closeRequest: null,
          });
        }
        pollStep += 1;
        if (pollStep === 1) {
          return Promise.reject(new Error("transient heartbeat failure"));
        }
        if (pollStep === 2) {
          return Promise.resolve({
            closeRequest: {
              requestId: "req-reject",
              reason: "user_close",
              graceMs: 2000,
              requestedAt: new Date().toISOString(),
            },
          });
        }
        if (pollStep === 3) {
          return Promise.resolve({
            closeRequest: {
              requestId: "req-cancel",
              reason: "user_close",
              graceMs: 2000,
              requestedAt: new Date().toISOString(),
            },
          });
        }
        if (pollStep === 4) {
          return Promise.resolve({
            closeRequest: null,
            cancelRequestId: "req-cancel",
          });
        }
        return Promise.resolve({
          closeRequest: {
            requestId: "req-accept",
            reason: "user_close",
            graceMs: 2000,
            requestedAt: new Date().toISOString(),
          },
        });
      },
    );
    mock.finishMock.mockResolvedValue({
      exitCode: 0,
      record: { status: "succeeded", outputCid: SAMPLE_CID },
    });

    vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    const code = await runPreparedApp(
      mock.client,
      makePreparedRun({ entryPath, origin: "exec", localInput: false }),
      () => {},
      { heartbeatIntervalMs: 15 },
    );

    expect(code).toBe(0);
    expect(mock.registerMock).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: "exec",
        readOnly: true,
        capabilities: ["shutdown-negotiation"],
      }),
    );
    expect(acks).toEqual([
      {
        requestId: "req-reject",
        decision: "rejected",
        code: "BUSY",
        reason: "compiling",
      },
      {
        requestId: "req-accept",
        decision: "accepted",
      },
    ]);
    expect(mock.unregisterMock).toHaveBeenCalledWith("sess-1", {
      saved: true,
      outputCid: SAMPLE_CID,
      exitCode: 0,
      signal: null,
      cancelled: false,
    });
  });

  it("handles descriptor without trailing newline, non-JSON/invalid JSON stdout, and oversized first line", async () => {
    // 1. Valid descriptor without trailing newline + failed finish status
    const entry1 = await writeChildScript(`
      process.stdout.write(${JSON.stringify(JSON.stringify(VALID_DESCRIPTOR))});
    `);
    const mock1 = createMockDaemonClient();
    mock1.finishMock.mockResolvedValue({
      exitCode: 1,
      record: {
        status: "failed",
        outputCid: null,
        error: { message: "app failed" },
      },
    });
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const code1 = await runPreparedApp(
      mock1.client,
      makePreparedRun({ entryPath: entry1, origin: "exec" }),
      () => {},
    );
    expect(code1).toBe(1);
    expect(mock1.unregisterMock).toHaveBeenCalledWith("sess-1", {
      crashed: true,
      exitCode: 0,
      signal: null,
      cancelled: false,
      error: "app failed",
    });

    // 2. Invalid JSON starting with '{' + register rejection ignored
    const entry2 = await writeChildScript(`
      process.stdout.write("{not valid json\\nsecond line\\n");
    `);
    const mock2 = createMockDaemonClient();
    const code2 = await runPreparedApp(
      mock2.client,
      makePreparedRun({ entryPath: entry2, origin: "exec" }),
      () => {},
    );
    expect(code2).toBe(0);
    expect(mock2.registerMock).not.toHaveBeenCalled();

    // 3. Oversized first line (> 64 KiB without newline)
    const entry3 = await writeChildScript(`
      process.stdout.write("x".repeat(${MAX_OPEN_DESCRIPTOR_LINE_BYTES + 16}));
    `);
    const mock3 = createMockDaemonClient();
    const code3 = await runPreparedApp(
      mock3.client,
      makePreparedRun({ entryPath: entry3, origin: "exec" }),
      () => {},
    );
    expect(code3).toBe(0);
    expect(mock3.registerMock).not.toHaveBeenCalled();
  });

  it("handles invalid IPC frame from child and finish failure with cancel fallback", async () => {
    const entry = await writeChildScript(`
      process.send({ invalid: true });
      setTimeout(() => {}, 1000);
    `);
    const mock = createMockDaemonClient();
    mock.finishMock.mockRejectedValueOnce(new Error("finish failed"));
    mock.cancelMock.mockResolvedValueOnce({ exitCode: 7 });

    const code = await runPreparedApp(
      mock.client,
      makePreparedRun({ entryPath: entry, origin: "exec" }),
      () => {},
    );
    expect(code).toBe(7);
    expect(mock.cancelMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ exitCode: 1, reason: "finish failed" }),
      expect.any(Object),
    );
  });

  it("rethrows when both finish and cancel fail, and when setup fails before spawn", async () => {
    // 1. Spawned, finish fails, cancel also fails -> rethrows finish error
    const entry = await writeChildScript(`process.stdout.write("ok\\n");`);
    const mock1 = createMockDaemonClient();
    mock1.finishMock.mockRejectedValueOnce(new Error("finish network err"));
    mock1.cancelMock.mockRejectedValueOnce(new Error("cancel also failed"));
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    await expect(
      runPreparedApp(
        mock1.client,
        makePreparedRun({ entryPath: entry, origin: "exec" }),
        () => {},
      ),
    ).rejects.toThrow("finish network err");

    // 2. Setup fails before spawn (logConfig stateDir is a file, not a directory)
    //    and cancel itself rejects (caught silently).
    const dir = await makeTempDir("cli-daemon-badlog");
    const blockingFile = join(dir, "not-a-dir");
    await writeFile(blockingFile, "x", "utf8");
    const mock2 = createMockDaemonClient();
    mock2.cancelMock.mockRejectedValueOnce(new Error("cancel failed"));

    await expect(
      runPreparedApp(
        mock2.client,
        makePreparedRun({
          entryPath: entry,
          origin: "exec",
          logConfig: { enabled: true, stateDir: blockingFile, runId: "r1" },
        }),
        () => {},
      ),
    ).rejects.toThrow();
    expect(mock2.cancelMock).toHaveBeenCalled();
  });

  it("handles session register/unregister failures, web-only descriptor, duplicate IPC id, log forward error, and fallback failure messages", async () => {
    // 1. Register rejects + unregister not called + completed with outputCid: null
    const webOnlyDesc = {
      version: 1 as const,
      appCid: SAMPLE_APP_CID,
      bundleCid: SAMPLE_CID,
      interfaces: { web: { url: "http://127.0.0.1:43211/" } },
    };
    const entry1 = await writeChildScript(
      `process.stdout.write(${JSON.stringify(JSON.stringify(webOnlyDesc) + "\n")});`,
    );
    const mock1 = createMockDaemonClient();
    mock1.registerMock.mockRejectedValueOnce(new Error("register down"));
    mock1.finishMock.mockResolvedValueOnce({
      exitCode: 0,
      record: { status: "completed", outputCid: null },
    });
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const preparedWithoutTarget = makePreparedRun({
      entryPath: entry1,
      origin: "exec",
    });
    delete preparedWithoutTarget.targetCid;
    expect(
      await runPreparedApp(mock1.client, preparedWithoutTarget, () => {}),
    ).toBe(0);
    expect(mock1.registerMock).toHaveBeenCalled();

    // 2. Unregister rejects + failed finish with no error.message + mcp-only descriptor
    const mcpOnlyDesc = {
      version: 1 as const,
      appCid: SAMPLE_APP_CID,
      bundleCid: SAMPLE_CID,
      interfaces: {
        mcp: {
          transport: "streamable-http" as const,
          url: "http://127.0.0.1:43212/mcp",
        },
      },
    };
    const entry2 = await writeChildScript(
      `process.stdout.write(${JSON.stringify(JSON.stringify(mcpOnlyDesc) + "\n")});`,
    );
    const mock2 = createMockDaemonClient();
    mock2.unregisterMock.mockRejectedValueOnce(new Error("unregister down"));
    mock2.finishMock.mockResolvedValueOnce({
      exitCode: 1,
      record: { status: "failed", outputCid: null },
    });
    expect(
      await runPreparedApp(
        mock2.client,
        makePreparedRun({ entryPath: entry2, origin: "exec" }),
        () => {},
      ),
    ).toBe(1);
    expect(mock2.unregisterMock).toHaveBeenCalledWith("sess-1", {
      crashed: true,
      exitCode: 0,
      signal: null,
      cancelled: false,
      error: "CLI session exited abnormally.",
    });

    // 3. Duplicate IPC frame id + oversized line ending with newline
    const entry3 = await writeChildScript(`
      process.stdout.write("a".repeat(${MAX_OPEN_DESCRIPTOR_LINE_BYTES - 2}));
      process.stdout.write("bbbbb\\n");
      process.send({ version: 1, id: 77, operation: "slow", args: null });
      process.send({ version: 1, id: 77, operation: "slow", args: null });
      setTimeout(() => {}, 1000);
    `);
    const mock3 = createMockDaemonClient();
    mock3.ipcMock.mockImplementation(
      (
        _r: string,
        op: string,
        _a?: unknown,
        opts?: { signal?: AbortSignal },
      ): Promise<unknown> => {
        void _a;
        if (op === "handshake") {
          return Promise.resolve({
            abiVersion: 1,
            appCid: SAMPLE_APP_CID,
            capabilities: ["vfs", "output", "open-session", "raw-block"],
          });
        }
        if (op === "identity") return Promise.resolve(SAMPLE_APP_CID);
        return new Promise((_res, rej) => {
          opts?.signal?.addEventListener("abort", () => {
            rej(new Error("aborted"));
          });
        });
      },
    );
    mock3.finishMock.mockResolvedValueOnce({
      exitCode: 1,
      record: { status: "failed", outputCid: null },
    });
    expect(
      await runPreparedApp(
        mock3.client,
        makePreparedRun({ entryPath: entry3, origin: "exec" }),
        () => {},
      ),
    ).toBe(1);
    expect(mock3.finishMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        fatalError: "Context request capacity or identity violation.",
      }),
      expect.any(Object),
    );

    // 4. Log forwarding failure triggers task.catch and reports logFailure
    const stateDir = await makeTempDir("cli-daemon-logfail");
    const entry4 = await writeChildScript(`
      process.stdout.write("trigger log error\\n");
    `);
    const mock4 = createMockDaemonClient();
    mock4.finishMock.mockResolvedValueOnce({
      exitCode: 1,
      record: { status: "failed", outputCid: null },
    });
    vi.spyOn(process.stdout, "write").mockImplementation(() => {
      throw new Error("stdout sink failed");
    });
    expect(
      await runPreparedApp(
        mock4.client,
        makePreparedRun({
          entryPath: entry4,
          origin: "exec",
          logConfig: { enabled: true, stateDir, runId: "run-logfail" },
        }),
        () => {},
      ),
    ).toBe(1);
    expect(mock4.finishMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({
        logComplete: false,
        logFailure: "stdout sink failed",
      }),
      expect.any(Object),
    );
  });

  it("handles SIGINT and SIGTERM listeners during runPreparedApp", async () => {
    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      const entry = await writeChildScript(`
        process.stdout.write("ready\\n");
        setInterval(() => {}, 1000);
      `);
      const mock = createMockDaemonClient();
      const expectedCode = sig === "SIGINT" ? 130 : 143;
      mock.finishMock.mockResolvedValue({
        exitCode: expectedCode,
        record: { status: "cancelled", outputCid: null },
      });

      let emitted = false;
      vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
        const str = String(chunk);
        if (!emitted && str.includes("ready")) {
          emitted = true;
          process.emit(sig);
        }
        return true;
      });

      const code = await runPreparedApp(
        mock.client,
        makePreparedRun({ entryPath: entry, origin: "exec" }),
        () => {},
      );
      expect(code).toBe(expectedCode);
      expect(mock.finishMock).toHaveBeenCalledWith(
        expect.any(String),
        expect.objectContaining({ cancellation: expectedCode }),
        expect.any(Object),
      );
    }
  });

  it("TC-22D: never triggers legacy 2-second auto SIGKILL when child replies unhandled to closeRequest", async () => {
    const entry = await writeChildScript(`
      process.on("message", (frame) => {
        if (frame && frame.kind === "lifecycle.shutdown.request") {
          process.send({
            version: 1,
            kind: "lifecycle.shutdown.response",
            requestId: frame.requestId,
            decision: "unhandled",
          });
          // Stay alive longer than the old 2s SIGKILL timer (e.g. 250ms with short check) then exit cleanly.
          setTimeout(() => process.exit(0), 250);
        }
      });
      process.stdout.write(${JSON.stringify(JSON.stringify(VALID_DESCRIPTOR) + "\n")});
      setInterval(() => {}, 1000);
    `);
    const mock = createMockDaemonClient();
    const acks: unknown[] = [];
    let sentClose = false;
    mock.heartbeatMock.mockImplementation(
      (_id: string, params?: { shutdownAck?: unknown }) => {
        if (params?.shutdownAck) {
          acks.push(params.shutdownAck);
          return Promise.resolve({
            ok: true,
            status: "closing",
            closeRequest: null,
          });
        }
        if (!sentClose) {
          sentClose = true;
          return Promise.resolve({
            closeRequest: {
              requestId: "req-unhandled",
              reason: "user_close",
              graceMs: 2000,
              requestedAt: new Date().toISOString(),
            },
          });
        }
        return Promise.resolve({ closeRequest: null });
      },
    );
    mock.finishMock.mockResolvedValue({
      exitCode: 0,
      record: { status: "succeeded", outputCid: null },
    });
    vi.spyOn(process.stdout, "write").mockImplementation(() => true);

    const code = await runPreparedApp(
      mock.client,
      makePreparedRun({ entryPath: entry, origin: "exec" }),
      () => {},
      { heartbeatIntervalMs: 15 },
    );
    expect(code).toBe(0);
    expect(acks).toHaveLength(1);
    expect(acks[0]).toMatchObject({
      requestId: "req-unhandled",
      decision: "unhandled",
      code: "LEGACY_NON_MCP_NO_CHANNEL",
    });
    expect(typeof (acks[0] as { reason?: unknown }).reason).toBe("string");
    // Child exited on its own with code 0 and signal null (no SIGTERM/SIGKILL sent!).
    expect(mock.finishMock).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ code: 0, signal: null }),
      expect.any(Object),
    );
  });

  it("handles CLI-origin legacy unhandled fallback for Category A1 (open-session) and Category A2 (stateless MCP channel)", async () => {
    // Category A1: open-session activated -> sends rejected with LEGACY_APP_NO_SHUTDOWN_HANDLER and NEVER closes ipab.mcp
    const entryA1 = await writeChildScript(`
      let openSent = false;
      process.on("message", (frame) => {
        if (!frame || typeof frame !== "object") return;
        if (frame.id === 1) {
          process.send({
            version: 1,
            id: 2,
            operation: "channelOpen",
            args: { name: "ipab.mcp" },
          });
          return;
        }
        if (frame.id === 2 && !openSent) {
          openSent = true;
          process.send({
            version: 1,
            id: 3,
            operation: "beginOpenSession",
            args: {},
          });
          return;
        }
        if (frame.kind === "lifecycle.shutdown.request") {
          process.send({
            version: 1,
            kind: "lifecycle.shutdown.response",
            requestId: frame.requestId,
            decision: "unhandled",
          });
          setTimeout(() => process.exit(0), 60);
        }
      });
      process.send({
        version: 1,
        id: 1,
        operation: "handshake",
        args: { clientAbiVersion: 1 },
      });
      setInterval(() => {}, 1000);
    `);

    const mockA1 = createMockDaemonClient();
    const acksA1: unknown[] = [];
    let sentCloseA1 = false;
    let openSessionHandled = false;
    const baseIpcA1 = mockA1.ipcMock.getMockImplementation()!;
    mockA1.ipcMock.mockImplementation((runId, operation, args, opts) => {
      if (operation === "beginOpenSession") {
        openSessionHandled = true;
      }
      return baseIpcA1(runId, operation, args, opts);
    });
    mockA1.heartbeatMock.mockImplementation((_id, params) => {
      if (params?.shutdownAck) {
        acksA1.push(params.shutdownAck);
        return Promise.resolve({
          ok: true,
          status: "active",
          closeRequest: null,
        });
      }
      if (openSessionHandled && !sentCloseA1) {
        sentCloseA1 = true;
        return Promise.resolve({
          closeRequest: {
            requestId: "req-a1",
            reason: "user_close",
            graceMs: 2000,
            requestedAt: new Date().toISOString(),
          },
        });
      }
      return Promise.resolve({ closeRequest: null });
    });
    mockA1.finishMock.mockResolvedValue({
      exitCode: 0,
      record: { status: "succeeded", outputCid: null },
    });

    const codeA1 = await runPreparedApp(
      mockA1.client,
      makePreparedRun({ entryPath: entryA1, origin: "open" }),
      () => {},
      { heartbeatIntervalMs: 15, openBrowser: false },
    );
    expect(codeA1).toBe(0);
    expect(acksA1).toHaveLength(1);
    expect(acksA1[0]).toMatchObject({
      requestId: "req-a1",
      decision: "rejected",
      code: "LEGACY_APP_NO_SHUTDOWN_HANDLER",
    });
    expect(typeof (acksA1[0] as { reason?: unknown }).reason).toBe("string");
    expect(mockA1.channelCloseMock).not.toHaveBeenCalledWith(
      expect.any(String),
      expect.any(String),
      "graceful_shutdown_fallback",
    );

    // Category A2: stateless MCP channel (no open-session) -> sends unhandled and closes ipab.mcp channel safely
    const entryA2 = await writeChildScript(`
      // Send the raw legacy response before the bootstrap's default unhandled response.
      process.prependListener("message", (frame) => {
        if (!frame || typeof frame !== "object") return;
        if (frame.id === 1) {
          process.send({
            version: 1,
            id: 2,
            operation: "channelOpen",
            args: { name: "ipab.mcp" },
          });
          return;
        }
        if (frame.kind === "lifecycle.shutdown.request") {
          process.send({
            version: 1,
            kind: "lifecycle.shutdown.response",
            requestId: frame.requestId,
            decision: "unhandled",
            code: "LEGACY_STATELESS",
            reason: "The stateless channel can close.",
          });
          return;
        }
        if (frame.kind === "channel.close") {
          process.exit(0);
        }
      });
      process.send({
        version: 1,
        id: 1,
        operation: "handshake",
        args: { clientAbiVersion: 1 },
      });
      setInterval(() => {}, 1000);
    `);

    const mockA2 = createMockDaemonClient();
    const acksA2: unknown[] = [];
    let sentCloseA2 = false;
    mockA2.heartbeatMock.mockImplementation((_id, params) => {
      if (params?.shutdownAck) {
        acksA2.push(params.shutdownAck);
        return Promise.resolve({
          ok: true,
          status: "closing",
          closeRequest: null,
        });
      }
      if (!sentCloseA2) {
        sentCloseA2 = true;
        return Promise.resolve({
          closeRequest: {
            requestId: "req-a2",
            reason: "user_close",
            graceMs: 2000,
            requestedAt: new Date().toISOString(),
          },
        });
      }
      return Promise.resolve({ closeRequest: null });
    });
    mockA2.finishMock.mockResolvedValue({
      exitCode: 0,
      record: { status: "succeeded", outputCid: null },
    });

    const codeA2 = await runPreparedApp(
      mockA2.client,
      makePreparedRun({ entryPath: entryA2, origin: "exec" }),
      () => {},
      { heartbeatIntervalMs: 15, openBrowser: false },
    );
    expect(codeA2).toBe(0);
    expect(acksA2).toEqual([
      {
        requestId: "req-a2",
        decision: "unhandled",
        code: "LEGACY_STATELESS",
        reason: "The stateless channel can close.",
      },
    ]);
    expect(mockA2.channelCloseMock).toHaveBeenCalledWith(
      expect.any(String),
      "ch-1",
      "graceful_shutdown_fallback",
    );
  });

  it("covers resolveLocalPathIfPresent, resolveOpenOrExecTarget, and resolveSwarmFromList edge branches", async () => {
    // resolveLocalPathIfPresent with name reference
    expect(await resolveLocalPathIfPresent("local:docs/readme")).toBe(
      "local:docs/readme",
    );

    // resolveOpenOrExecTarget with name reference, leading-slash path without/with explicitSwarm, and absolute nonexistent path
    expect(await resolveOpenOrExecTarget("local:docs/readme")).toBe(
      "local:docs/readme",
    );
    await expect(
      resolveOpenOrExecTarget("/definitely-nonexistent-ipab-path-xyz"),
    ).rejects.toThrow(/To target a Swarm path/i);
    expect(
      await resolveOpenOrExecTarget(
        "/definitely-nonexistent-ipab-path-xyz",
        "local",
      ),
    ).toBe("definitely-nonexistent-ipab-path-xyz");
    await expect(
      resolveOpenOrExecTarget(
        resolve("definitely-nonexistent-abs-ipab-target-xyz"),
      ),
    ).rejects.toThrow(/Local path does not exist/i);

    // ISS-008: non-existent relative paths resolve against caller CWD, while allowAppShortName passes valid short App names through
    await expect(
      resolveOpenOrExecTarget("missing-rel-dir/app-bundle", undefined, {
        allowAppShortName: true,
      }),
    ).rejects.toThrow(
      `Local path does not exist: ${resolve("missing-rel-dir/app-bundle")}.`,
    );
    await expect(
      resolveOpenOrExecTarget("definitely-nonexistent-short-target"),
    ).rejects.toThrow(
      `Local path does not exist: ${resolve("definitely-nonexistent-short-target")}.`,
    );
    expect(
      await resolveOpenOrExecTarget("md-editor", "work", {
        allowAppShortName: true,
      }),
    ).toBe("md-editor");

    // resolveSwarmFromList: byTrimmedUrl and bySwarmId
    const swarms = [
      {
        cid: "http://127.0.0.1:8787",
        alias: "my-hub",
        local: false,
        swarmId: "sw-id-999",
      },
    ];
    expect(resolveSwarmFromList(swarms, "http://127.0.0.1:8787/")).toBe(
      "http://127.0.0.1:8787",
    );
    expect(resolveSwarmFromList(swarms, "sw-id-999")).toBe(
      "http://127.0.0.1:8787",
    );
  });
});
