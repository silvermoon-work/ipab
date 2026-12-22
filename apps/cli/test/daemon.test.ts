import { EventEmitter } from "node:events";
import { performance } from "node:perf_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import type * as ChildProcess from "node:child_process";
import type * as NodeFs from "node:fs";
import {
  createDaemonSignalShutdownHandler,
  daemonResponsive,
  ensureDaemon,
  rotateDaemonLogIfOversized,
  sameStateDir,
  serveDaemon,
  setDaemonShutdownAccepted,
  stopDaemon,
  type DaemonApiHandler,
} from "../src/daemon.js";
import {
  privateDirectory,
  readPrivate,
  writePrivate,
} from "../src/swarm-files.js";
import type * as Identity from "../src/identity.js";
import * as privateFiles from "../src/swarm-files.js";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn<typeof ChildProcess.spawn>(),
  spawnSync: vi.fn<typeof ChildProcess.spawnSync>(),
  existsSync: vi.fn<typeof NodeFs.existsSync>(),
}));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof ChildProcess>()),
  spawn: mocks.spawn,
  spawnSync: mocks.spawnSync,
}));
vi.mock("node:fs", async (original) => {
  const fs = await original<typeof NodeFs>();
  mocks.existsSync.mockImplementation(fs.existsSync);
  return {
    ...fs,
    existsSync: mocks.existsSync,
  };
});
vi.mock("../src/identity.js", async (original) => {
  const identity = await original<typeof Identity>();
  return {
    ...identity,
    secureNew: identity.protectedPath,
    verifyAccountOnlyPaths: () => Promise.resolve(),
  };
});

// Synthetic PID above OS pid_max (Linux 4194304, macOS 99998) and odd (invalid on Windows)
// so mocked child cleanup never probes or signals a live OS process.
const SYNTHETIC_CHILD_PID = 999_999_999;

describe("on-demand daemon lifecycle", { tags: ["release-e2e"] }, () => {
  let stateDir: string;
  let close: (() => Promise<void>) | undefined;
  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.spawnSync.mockReturnValue({
      pid: 0,
      output: [],
      stdout: "",
      stderr: "",
      status: 1,
      signal: null,
    });
    stateDir = resolve(".test-work", `daemon-${randomUUID()}`);
    await mkdir(stateDir, { recursive: true });
  });
  afterEach(async () => {
    await close?.();
    close = undefined;
    vi.restoreAllMocks();
    await rm(stateDir, { recursive: true, force: true });
  });
  it("verifies live, authenticated, state-bound readiness and removes the endpoint on shutdown", async () => {
    expect(await daemonResponsive(stateDir)).toBe(false);
    close = await serveDaemon(stateDir);
    expect(await daemonResponsive(stateDir)).toBe(true);
    const directory = join(stateDir, "swarm-daemon");
    const endpoint = (await readPrivate<{ port: number; token: string }>(
      directory,
      "endpoint.json",
    ))!;
    expect(
      (await fetch(`http://127.0.0.1:${endpoint.port}/health`)).status,
    ).toBe(403);
    expect(
      (
        await fetch(`http://127.0.0.1:${endpoint.port}/other`, {
          headers: { authorization: `Bearer ${endpoint.token}` },
        })
      ).status,
    ).toBe(403);
    await writePrivate(directory, "endpoint.json", {
      ...endpoint,
      pid: process.pid + 1,
    });
    expect(await daemonResponsive(stateDir)).toBe(false);
    await writePrivate(directory, "endpoint.json", {
      ...endpoint,
      pid: process.pid,
      token: "0".repeat(64),
    });
    expect(await daemonResponsive(stateDir)).toBe(false);
    await close();
    close = undefined;
    expect(await daemonResponsive(stateDir)).toBe(false);
  });
  it.each([
    { body: undefined, force: false },
    { body: "{", force: false },
    { body: "null", force: false },
    { body: '{"force":"true"}', force: false },
    { body: '{"force":true}', force: true },
  ])(
    "negotiates daemon shutdown before accepting force=$force from $body",
    async ({ body, force }) => {
      let port = 0;
      let token = "";
      const onShutdown = vi.fn();
      const beforeShutdown = vi.fn((options: { force: boolean }) => ({
        accepted: options.force,
      }));
      close = await serveDaemon(stateDir, {
        publishEndpoint: false,
        onEndpoint: (info) => {
          port = info.port;
          token = info.token;
        },
        beforeShutdown,
        onShutdown,
      });
      const response = await fetch(
        `http://127.0.0.1:${port}/v1/daemon/shutdown`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          ...(body !== undefined ? { body } : {}),
        },
      );
      expect(beforeShutdown).toHaveBeenCalledWith({ force });
      expect(response.status).toBe(force ? 200 : 409);
      if (force) {
        expect(await response.json()).toEqual({ ok: true });
        await vi.waitFor(() => {
          expect(onShutdown).toHaveBeenCalledOnce();
        });
      } else {
        expect(await response.json()).toMatchObject({
          code: "DAEMON_SHUTDOWN_REJECTED",
        });
        expect(onShutdown).not.toHaveBeenCalled();
        expect(
          (
            await fetch(`http://127.0.0.1:${port}/health`, {
              headers: { authorization: `Bearer ${token}` },
            })
          ).status,
        ).toBe(200);
      }
    },
  );

  it.each(["error", "string"] as const)(
    "redacts the daemon token when the shutdown gate fails with a %s",
    async (kind) => {
      let port = 0;
      let token = "";
      const onShutdown = vi.fn();
      const beforeShutdown =
        vi.fn<
          (options: { force: boolean }) => Promise<{ accepted: boolean }>
        >();
      close = await serveDaemon(stateDir, {
        publishEndpoint: false,
        onEndpoint: (info) => {
          port = info.port;
          token = info.token;
        },
        beforeShutdown,
        onShutdown,
      });
      const message = `Unable to negotiate ${token}`;
      beforeShutdown.mockRejectedValueOnce(
        kind === "error" ? new Error(message) : message,
      );
      const response = await fetch(
        `http://127.0.0.1:${port}/v1/daemon/shutdown`,
        {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
        },
      );
      expect(response.status).toBe(500);
      expect(await response.json()).toMatchObject({
        code: "DAEMON_ERROR",
        message: "Unable to negotiate [redacted]",
      });
      expect(onShutdown).not.toHaveBeenCalled();
      expect(
        (
          await fetch(`http://127.0.0.1:${port}/health`, {
            headers: { authorization: `Bearer ${token}` },
          })
        ).status,
      ).toBe(200);
    },
  );

  it.each([
    "fallback",
    "accepted",
    "pending",
    "rejected",
    "ndjson-error",
    "ndjson-implicit",
    "ndjson-accepted",
    "throws",
    "written-throws",
  ] as const)("honors the shutdown API handler's %s response", async (kind) => {
    let port = 0;
    let token = "";
    const onShutdown = vi.fn();
    const handler = Object.assign(vi.fn<DaemonApiHandler>(), {
      handlesDaemonShutdown: true,
    });
    handler.mockImplementation((_request, response) => {
      if (kind === "fallback") return false;
      if (kind === "throws") throw new Error(`Failed ${token}`);
      if (kind === "written-throws") {
        response.writeHead(503);
        response.write("Shutdown unavailable.");
        throw new Error(`Failed ${token}`);
      }
      if (
        kind === "ndjson-error" ||
        kind === "ndjson-implicit" ||
        kind === "ndjson-accepted"
      ) {
        if (kind === "ndjson-error") setDaemonShutdownAccepted(response, false);
        if (kind === "ndjson-accepted")
          setDaemonShutdownAccepted(response, true);
        response.writeHead(200, {
          "content-type": "application/x-ndjson; charset=utf-8",
        });
        response.end(
          `${JSON.stringify(
            kind === "ndjson-accepted"
              ? { type: "result", data: { ok: true } }
              : { type: "error", code: "PAYLOAD_TOO_LARGE", exitCode: 2 },
          )}\n`,
        );
        return true;
      }
      const status = kind === "rejected" ? 409 : kind === "pending" ? 202 : 200;
      response.writeHead(status, { "content-type": "application/json" });
      if (kind === "pending") {
        setImmediate(() => response.end('{"ok":true}'));
      } else {
        response.end(JSON.stringify({ ok: kind !== "rejected" }));
      }
      return true;
    });
    close = await serveDaemon(stateDir, {
      publishEndpoint: false,
      onEndpoint: (info) => {
        port = info.port;
        token = info.token;
      },
      apiHandler: handler,
      ...(kind !== "fallback" ? { onShutdown } : {}),
    });
    const response = await fetch(
      `http://127.0.0.1:${port}/v1/daemon/shutdown`,
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
      },
    );
    const text = await response.text();
    expect(handler).toHaveBeenCalledOnce();
    if (
      kind === "rejected" ||
      kind === "ndjson-error" ||
      kind === "ndjson-implicit" ||
      kind === "throws" ||
      kind === "written-throws"
    ) {
      expect(response.status).toBe(
        kind === "rejected"
          ? 409
          : kind === "ndjson-error" || kind === "ndjson-implicit"
            ? 200
            : kind === "throws"
              ? 500
              : 503,
      );
      expect(text).not.toContain(token);
      if (kind === "throws") expect(text).toContain("[redacted]");
      if (kind === "written-throws") expect(text).toBe("Shutdown unavailable.");
      expect(onShutdown).not.toHaveBeenCalled();
      expect(
        (
          await fetch(`http://127.0.0.1:${port}/health`, {
            headers: { authorization: `Bearer ${token}` },
          })
        ).status,
      ).toBe(200);
    } else {
      expect(response.status).toBe(kind === "pending" ? 202 : 200);
      if (kind === "ndjson-accepted") {
        expect(JSON.parse(text.trim())).toEqual({
          type: "result",
          data: { ok: true },
        });
      } else {
        expect(JSON.parse(text)).toEqual({ ok: true });
      }
      if (kind !== "fallback") {
        await vi.waitFor(() => {
          expect(onShutdown).toHaveBeenCalledOnce();
        });
      }
    }
  });

  it.each([
    {
      payload: {
        code: "DAEMON_SHUTDOWN_REJECTED",
        message: "App refused.",
        details: { rejectedSessions: ["s-refused"] },
      },
      code: "DAEMON_SHUTDOWN_REJECTED",
      message: "App refused.",
      force: false,
    },
    {
      payload: {
        code: "DAEMON_SHUTDOWN_REJECTED",
        rejectedSessions: ["s-refused"],
        timedOutSessions: ["s-timeout"],
      },
      code: "DAEMON_SHUTDOWN_REJECTED",
      message: "Resolve them",
      force: true,
    },
    {
      payload: {},
      code: "DAEMON_STOP_FAILED",
      message: "HTTP 409",
      force: false,
    },
  ])(
    "reports $code without claiming that the daemon stopped",
    async ({ payload, code, message, force }) => {
      const beforeShutdown = vi.fn(() => ({ accepted: false, payload }));
      close = await serveDaemon(stateDir, { beforeShutdown });
      const stopping = stopDaemon(stateDir, { force });
      await expect(stopping).rejects.toMatchObject({
        code,
        ...(code === "DAEMON_SHUTDOWN_REJECTED"
          ? {
              details:
                "details" in payload
                  ? payload.details
                  : {
                      rejectedSessions: ["s-refused"],
                      timedOutSessions: ["s-timeout"],
                    },
            }
          : {}),
      });
      await expect(stopping).rejects.toThrow(message);
      expect(beforeShutdown).toHaveBeenCalledWith({ force });
      expect(await daemonResponsive(stateDir)).toBe(true);
    },
  );

  it("preserves a shutdown gate's explicit status and surfaces a stop transport failure", async () => {
    close = await serveDaemon(stateDir, {
      beforeShutdown: () => ({
        accepted: false,
        statusCode: 423,
        payload: { message: "Shutdown locked." },
      }),
    });
    await expect(stopDaemon(stateDir)).rejects.toMatchObject({
      code: "DAEMON_STOP_FAILED",
      message: "Shutdown locked.",
    });
    const realFetch = globalThis.fetch;
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url =
        typeof input === "string"
          ? input
          : input instanceof URL
            ? input.href
            : input.url;
      if (url.endsWith("/v1/daemon/shutdown")) {
        return Promise.reject(new Error("Connection reset."));
      }
      return realFetch(input, init);
    });
    const failedStop = stopDaemon(stateDir);
    await expect(failedStop).rejects.toMatchObject({
      code: "DAEMON_STOP_FAILED",
    });
    await expect(failedStop).rejects.toThrow("Connection reset.");
  });

  it("does not claim stop success when an accepted shutdown leaves the process alive", async () => {
    close = await serveDaemon(stateDir, {
      beforeShutdown: () => ({ accepted: true }),
    });
    await expect(
      stopDaemon(stateDir, { timeoutMs: 10, force: true }),
    ).rejects.toMatchObject({ code: "DAEMON_STOP_TIMEOUT" });
  });

  it("rejects malformed endpoint records instead of treating them as missing", async () => {
    const directory = await privateDirectory(stateDir, "swarm-daemon");
    await writePrivate(directory, "endpoint.json", {
      pid: 0,
      port: 80,
      token: "bad",
    });
    await expect(ensureDaemon(stateDir, {})).rejects.toThrow(
      "Invalid daemon endpoint",
    );
    expect(mocks.spawn).not.toHaveBeenCalled();
  });
  it("tolerates a readiness record removed during shutdown, but propagates other read errors", async () => {
    const read = vi.spyOn(privateFiles, "readPrivate");
    read.mockRejectedValueOnce(
      Object.assign(new Error("removed during read"), { code: "ENOENT" }),
    );
    expect(await daemonResponsive(stateDir)).toBe(false);
    read.mockRejectedValueOnce(
      Object.assign(new Error("permission denied"), { code: "EACCES" }),
    );
    await expect(daemonResponsive(stateDir)).rejects.toThrow(
      "permission denied",
    );
  });
  it(
    "launches one detached manager for concurrent callers, preserves environment and reuses a responsive daemon",
    { timeout: 20_000 },
    async () => {
      const child = Object.assign(new EventEmitter(), {
        pid: SYNTHETIC_CHILD_PID,
        exitCode: null,
        signalCode: null,
        unref: vi.fn(),
        kill: vi.fn(),
      });
      mocks.spawn.mockImplementation(() => {
        setImmediate(() => {
          void serveDaemon(stateDir)
            .then((stop) => {
              close = stop;
            })
            .catch((cause: unknown) => child.emit("error", cause));
        });
        return child as unknown as ChildProcess.ChildProcess;
      });
      const diagnostic = vi.fn();
      const launches = await Promise.allSettled([
        ensureDaemon(stateDir, { CUSTOM: "preserved" }, diagnostic),
        ensureDaemon(stateDir, { CUSTOM: "preserved" }, diagnostic),
      ]);
      expect(launches.map((result) => result.status)).toEqual([
        "fulfilled",
        "fulfilled",
      ]);
      expect(mocks.spawn).toHaveBeenCalledOnce();
      expect(mocks.spawn.mock.calls[0]?.[1]).toEqual([
        expect.stringMatching(/main\.js$/),
        "--state-dir",
        stateDir,
        "daemon",
        "run",
      ]);
      expect(mocks.spawn.mock.calls[0]?.[2]).toMatchObject({
        detached: true,
        shell: false,
        windowsHide: true,
        env: { CUSTOM: "preserved" },
      });
      expect(child.unref).toHaveBeenCalledOnce();
      expect(child.kill).not.toHaveBeenCalled();
      await ensureDaemon(stateDir, {});
      expect(mocks.spawn).toHaveBeenCalledOnce();
      expect(diagnostic).toHaveBeenCalledWith(
        expect.stringContaining("background"),
      );
    },
  );
  it.each(["error", "exit"] as const)(
    "surfaces child %s and preserves the log for recovery",
    { timeout: 20_000 },
    async (event) => {
      const child = Object.assign(new EventEmitter(), {
        pid: SYNTHETIC_CHILD_PID,
        exitCode: null,
        signalCode: null,
        unref: vi.fn(),
        kill: vi.fn(),
      });
      mocks.spawn.mockImplementation(() => {
        setImmediate(() =>
          child.emit(event, event === "error" ? new Error("spawn denied") : 1),
        );
        return child as unknown as ChildProcess.ChildProcess;
      });
      await expect(ensureDaemon(stateDir, {})).rejects.toThrow(
        "Could not start background IPAB daemon",
      );
      expect(child.kill).toHaveBeenCalledOnce();
      const logfile = join(stateDir, "swarm-daemon", "daemon.log");
      await writeFile(logfile, "existing diagnostics\n");
      await expect(ensureDaemon(stateDir, {})).rejects.toThrow("Inspect");
      const savedLog = await readFile(logfile, "utf8");
      expect(savedLog).toContain("existing diagnostics\n");
      expect(savedLog).toContain("[daemon-launch] failed");
    },
  );
  it(
    "reports startup timeout and stops only the child it launched",
    { timeout: 20_000 },
    async () => {
      const child = Object.assign(new EventEmitter(), {
        pid: SYNTHETIC_CHILD_PID,
        exitCode: null,
        signalCode: null,
        unref: vi.fn(),
        kill: vi.fn(),
      });
      const realPerfNow = performance.now.bind(performance);
      const base = realPerfNow();
      let clockReads = 0;
      mocks.spawn.mockImplementation(() => {
        // Arm the monotonic readiness clock only after acquiring the launch lock.
        vi.spyOn(performance, "now").mockImplementation(() =>
          clockReads++ <= 1 ? base : base + 35_000,
        );
        return child as unknown as ChildProcess.ChildProcess;
      });
      await expect(ensureDaemon(stateDir, {})).rejects.toThrow("Timed out");
      expect(child.kill).toHaveBeenCalledOnce();
    },
  );
  it("retries a stale endpoint when its process is no longer responsive", async () => {
    close = await serveDaemon(stateDir);
    const directory = await privateDirectory(stateDir, "swarm-daemon");
    const endpoint = await readPrivate(directory, "endpoint.json");
    await close();
    close = undefined;
    await writePrivate(directory, "endpoint.json", endpoint);
    expect(await daemonResponsive(stateDir)).toBe(false);
  });

  it("BUG-036: WMI Windows launcher sets ShowWindow=0 and CreateFlags=DETACHED_PROCESS, hides PowerShell worker with null profile env, and suppresses fallback", async () => {
    const fakeSysRoot = "C:\\FakeWindows";
    const expectedPsPath = join(
      fakeSysRoot,
      "System32",
      "WindowsPowerShell",
      "v1.0",
      "powershell.exe",
    );
    const defaultExistsSync = mocks.existsSync.getMockImplementation();
    mocks.existsSync.mockImplementation((target) =>
      String(target) === expectedPsPath
        ? true
        : (defaultExistsSync?.(target) ?? false),
    );
    try {
      mocks.spawnSync.mockReturnValueOnce({
        pid: 0,
        output: [],
        stdout: `${String(SYNTHETIC_CHILD_PID)}\n`,
        stderr: "",
        status: 0,
        signal: null,
      });

      const wmiEndpoint = {
        pid: SYNTHETIC_CHILD_PID,
        port: 44123,
        url: "http://127.0.0.1:44123/",
        stateDir,
        token: "b".repeat(64),
      };
      await ensureDaemon(
        stateDir,
        {
          SystemRoot: fakeSysRoot,
          PSModulePath: "C:\\ShouldBeStripped",
          USERPROFILE: "C:\\ShouldBeRedirected",
        },
        undefined,
        {
          platform: "win32",
          probe: () =>
            Promise.resolve(
              mocks.spawnSync.mock.calls.length > 0
                ? { endpoint: wmiEndpoint }
                : { endpoint: null, category: "endpoint_missing" },
            ),
          isAlive: () => true,
        },
      );

      expect(mocks.spawn).not.toHaveBeenCalled();
      expect(mocks.spawnSync).toHaveBeenCalledOnce();
      const psArgs = mocks.spawnSync.mock.calls[0]?.[1] as string[];
      const psOpts = mocks.spawnSync.mock.calls[0]?.[2] as Record<
        string,
        unknown
      >;
      expect(psOpts).toMatchObject({
        cwd: fakeSysRoot,
        windowsHide: true,
        shell: false,
        stdio: ["pipe", "pipe", "pipe"],
      });
      const psEnv = psOpts.env as Record<string, string | undefined>;
      expect(psEnv.HOME).toBe("\\\\.\\NUL");
      expect(psEnv.USERPROFILE).toBe("\\\\.\\NUL");
      expect(psEnv.APPDATA).toBe("\\\\.\\NUL");
      expect(psEnv.LOCALAPPDATA).toBe("\\\\.\\NUL");
      expect(
        Object.keys(psEnv).some((k) => k.toLowerCase() === "psmodulepath"),
      ).toBe(false);

      const encIdx = psArgs.indexOf("-EncodedCommand");
      expect(encIdx).toBeGreaterThan(-1);
      const decodedScript = Buffer.from(psArgs[encIdx + 1]!, "base64").toString(
        "utf16le",
      );
      expect(decodedScript).toContain("$startup.ShowWindow = [uint16]0");
      expect(decodedScript).toContain("$startup.CreateFlags = [uint32]8");
      expect(decodedScript).not.toContain("Start-Process");
      expect(decodedScript).not.toContain("CREATE_NEW_CONSOLE");
      expect(decodedScript).not.toContain("CREATE_NO_WINDOW");
    } finally {
      if (defaultExistsSync) {
        mocks.existsSync.mockImplementation(defaultExistsSync);
      }
    }
  });
  it("validates loopback URLs, port ranges, EADDRINUSE, HEAD requests, and 403 paths on serveDaemon", async () => {
    const { openLoopbackUrl } = await import("../src/daemon.js");
    expect(() => {
      openLoopbackUrl("https://evil.example/");
    }).toThrow("non-loopback");
    const fakeChild = Object.assign(new EventEmitter(), { unref: vi.fn() });
    mocks.spawn.mockReturnValueOnce(
      fakeChild as unknown as ChildProcess.ChildProcess,
    );
    openLoopbackUrl("http://127.0.0.1:4321/");
    expect(fakeChild.unref).toHaveBeenCalledOnce();
    expect(fakeChild.listenerCount("error")).toBeGreaterThan(0);
    expect(() => {
      fakeChild.emit(
        "error",
        Object.assign(new Error("spawn xdg-open ENOENT"), { code: "ENOENT" }),
      );
    }).not.toThrow();

    const { openBrowserSessionUrl } = await import("../src/daemon.js");
    const sessionChild = Object.assign(new EventEmitter(), { unref: vi.fn() });
    mocks.spawn.mockReturnValueOnce(
      sessionChild as unknown as ChildProcess.ChildProcess,
    );
    openBrowserSessionUrl("http://127.0.0.1:4321/ui/sessions/s-err", {});
    expect(sessionChild.unref).toHaveBeenCalledOnce();
    expect(sessionChild.listenerCount("error")).toBeGreaterThan(0);
    expect(() => {
      sessionChild.emit(
        "error",
        Object.assign(new Error("spawn xdg-open ENOENT"), { code: "ENOENT" }),
      );
    }).not.toThrow();

    await expect(serveDaemon(stateDir, { port: 70000 })).rejects.toThrow();

    let boundPort = 0;
    let boundToken = "";
    close = await serveDaemon(stateDir, {
      onListen: (info) => {
        boundPort = info.port;
      },
      onEndpoint: (info) => {
        boundToken = info.token;
      },
    });
    const base = `http://127.0.0.1:${boundPort}`;
    expect((await fetch(`${base}/`, { method: "HEAD" })).status).toBe(403);
    expect((await fetch(`${base}/api/status`, { method: "HEAD" })).status).toBe(
      401,
    );
    expect(
      (
        await fetch(`${base}/api/status`, {
          method: "HEAD",
          headers: { authorization: `Bearer ${boundToken}` },
        })
      ).status,
    ).toBe(200);
    expect((await fetch(`${base}/forbidden`)).status).toBe(403);
    await expect(serveDaemon(stateDir, { port: boundPort })).rejects.toThrow(
      "already in use",
    );
  });

  it("rejects oversized beforeShutdown request bodies with 413 without invoking beforeShutdown", async () => {
    const beforeShutdown = vi.fn(() => ({ accepted: true }));
    let port = 0;
    let token = "";
    close = await serveDaemon(stateDir, {
      beforeShutdown,
      onEndpoint: (info) => {
        port = info.port;
        token = info.token;
      },
    });

    // 1. Oversized body with explicit Content-Length (> 64 KiB)
    const oversizedPayload = JSON.stringify({
      force: true,
      pad: "x".repeat(65 * 1024),
    });
    const resFixed = await fetch(
      `http://127.0.0.1:${port}/v1/daemon/shutdown`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: oversizedPayload,
      },
    );
    expect(resFixed.status).toBe(413);
    await expect(resFixed.json()).resolves.toMatchObject({
      code: "PAYLOAD_TOO_LARGE",
    });
    expect(beforeShutdown).not.toHaveBeenCalled();

    // 2. Oversized body sent with chunked Transfer-Encoding (no Content-Length)
    const { request: httpRequest } = await import("node:http");
    const chunkedResult = await new Promise<{ status: number; body: string }>(
      (resolveReq, rejectReq) => {
        const req = httpRequest(
          {
            host: "127.0.0.1",
            port,
            path: "/v1/daemon/shutdown",
            method: "POST",
            headers: {
              authorization: `Bearer ${token}`,
              "transfer-encoding": "chunked",
            },
          },
          (res) => {
            const chunks: Buffer[] = [];
            res.on("data", (chunk: Buffer) => chunks.push(chunk));
            res.on("end", () => {
              resolveReq({
                status: res.statusCode ?? 0,
                body: Buffer.concat(chunks).toString("utf8"),
              });
            });
          },
        );
        req.on("error", rejectReq);
        req.write("a".repeat(40 * 1024));
        req.write("b".repeat(30 * 1024));
        req.end();
      },
    );
    expect(chunkedResult.status).toBe(413);
    expect(JSON.parse(chunkedResult.body)).toMatchObject({
      code: "PAYLOAD_TOO_LARGE",
    });
    expect(beforeShutdown).not.toHaveBeenCalled();

    // 3. Valid small body still succeeds after 413 rejections
    const okRes = await fetch(`http://127.0.0.1:${port}/v1/daemon/shutdown`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ force: true }),
    });
    expect(okRes.status).toBe(200);
    expect(beforeShutdown).toHaveBeenCalledOnce();
    expect(beforeShutdown).toHaveBeenCalledWith({ force: true });
  });

  it("validates browser session URLs, suppresses browser launch in test/headless env, and spawns when enabled", async () => {
    const { isCanonicalWebAppRootUrl, openBrowserSessionUrl, openWebAppUrl } =
      await import("../src/daemon.js");
    expect(() => {
      openBrowserSessionUrl("https://evil.example/ui/sessions/s1");
    }).toThrow("non-loopback");
    expect(() => {
      openBrowserSessionUrl("http://127.0.0.1:4321/other");
    }).toThrow("non-loopback");
    expect(() => {
      openBrowserSessionUrl("http://127.0.0.1:4321/");
    }).toThrow("non-loopback");

    openBrowserSessionUrl("http://127.0.0.1:4321/ui/sessions/s1", {
      IPAB_NO_OPEN_BROWSER: "1",
    });
    openBrowserSessionUrl("http://localhost:4321/ui/sessions/s1?token=abcdef", {
      VITEST: "true",
    });
    expect(mocks.spawn).not.toHaveBeenCalled();

    const fakeChild = Object.assign(new EventEmitter(), { unref: vi.fn() });
    mocks.spawn.mockReturnValueOnce(
      fakeChild as unknown as ChildProcess.ChildProcess,
    );
    openBrowserSessionUrl("http://127.0.0.1:4321/ui/sessions/s1", {});
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(fakeChild.unref).toHaveBeenCalledOnce();

    // Strict narrow Web App root URL validation and opening
    expect(isCanonicalWebAppRootUrl("http://127.0.0.1:1/")).toBe(true);
    expect(isCanonicalWebAppRootUrl("http://127.0.0.1:4321/")).toBe(true);
    expect(isCanonicalWebAppRootUrl("http://127.0.0.1:65535/")).toBe(true);
    for (const invalidWebUrl of [
      "http://127.0.0.1:0/",
      "http://127.0.0.1:04321/",
      "http://127.0.0.1:65536/",
      "http://127.0.0.1:4321",
      "http://127.0.0.1:4321/ui/sessions/s1",
      "http://127.0.0.1:4321/?token=abc",
      "http://127.0.0.1:4321/#hash",
      "http://user:pass@127.0.0.1:4321/",
      "http://localhost:4321/",
      "https://127.0.0.1:4321/",
      "https://evil.example/",
    ]) {
      expect(isCanonicalWebAppRootUrl(invalidWebUrl)).toBe(false);
      expect(() => {
        openWebAppUrl(invalidWebUrl, {});
      }).toThrow("non-loopback Web App root URL");
    }

    expect(() => {
      openWebAppUrl("http://127.0.0.1:4321/", {}, { excludePort: 4321 });
    }).toThrow("daemon port");

    mocks.spawn.mockClear();
    openWebAppUrl("http://127.0.0.1:4321/", { IPAB_NO_OPEN_BROWSER: "1" });
    openWebAppUrl("http://127.0.0.1:4321/", { VITEST: "true" });
    expect(mocks.spawn).not.toHaveBeenCalled();

    const webChild = Object.assign(new EventEmitter(), { unref: vi.fn() });
    mocks.spawn.mockReturnValueOnce(
      webChild as unknown as ChildProcess.ChildProcess,
    );
    openWebAppUrl("http://127.0.0.1:4322/", {}, { excludePort: 4321 });
    expect(mocks.spawn).toHaveBeenCalledOnce();
    expect(webChild.unref).toHaveBeenCalledOnce();
  });

  it("covers browser host, /v1, /mcp routing, token redaction, and idle shutdown", async () => {
    let endpointInfo: { port: number; token: string } | undefined;
    let activeWork = true;
    const onShutdown = vi.fn();

    close = await serveDaemon(stateDir, {
      publishEndpoint: false,
      env: { IPAB_DAEMON_IDLE_TIMEOUT_MS: "40" },
      hasActiveWork: () => activeWork,
      onShutdown,
      onEndpoint: (info) => {
        endpointInfo = { port: info.port, token: info.token };
      },
    });
    expect(endpointInfo).toBeDefined();
    const { port, token } = endpointInfo!;
    const base = `http://127.0.0.1:${port}`;
    const authHeaders = { authorization: `Bearer ${token}` };

    // publishEndpoint: false should not write endpoint.json.
    expect(
      await readPrivate(join(stateDir, "swarm-daemon"), "endpoint.json"),
    ).toBeUndefined();

    // Unmounted browser host, /v1, and /mcp handlers return explicit 404/403/405.
    expect((await fetch(`${base}/ui/sessions/s1`)).status).toBe(404);
    expect((await fetch(`${base}/v1/store`)).status).toBe(403);
    expect(
      (
        await fetch(`${base}/v1/store`, {
          headers: { ...authHeaders, origin: "https://evil.example" },
        })
      ).status,
    ).toBe(403);
    expect(
      (await fetch(`${base}/v1/store`, { headers: authHeaders })).status,
    ).toBe(404);
    expect(
      (
        await fetch(`${base}/v1/daemon/shutdown`, {
          method: "GET",
          headers: authHeaders,
        })
      ).status,
    ).toBe(405);
    expect((await fetch(`${base}/mcp`)).status).toBe(403);
    expect((await fetch(`${base}/mcp`, { headers: authHeaders })).status).toBe(
      404,
    );

    // While activeWork is true, idle timer reschedules rather than shutting down.
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 70));
    expect(onShutdown).not.toHaveBeenCalled();

    // Once idle, onShutdown fires.
    activeWork = false;
    await new Promise((resolveTimer) => setTimeout(resolveTimer, 90));
    expect(onShutdown).toHaveBeenCalledOnce();
    await close();
    close = undefined;

    // Mounted handlers returning false, throwing Error (with token), and throwing non-Error after headersSent.
    let mode: "unhandled" | "error" | "after-headers" = "unhandled";
    const handler = (
      _req: unknown,
      res: {
        writeHead: (code: number) => void;
        write: (chunk: string) => void;
      },
    ) => {
      if (mode === "unhandled") return false;
      if (mode === "error") throw new Error(`leaked ${token2} secret`);
      res.writeHead(200);
      res.write("partial");
      const nonError: unknown = "non-error-after-headers";
      throw nonError as Error;
    };
    let port2 = 0;
    let token2 = "";
    const shutdown2 = vi.fn();
    close = await serveDaemon(stateDir, {
      publishEndpoint: false,
      env: { IPAB_DAEMON_IDLE_TIMEOUT_MS: "invalid" },
      onShutdown: shutdown2,
      onEndpoint: (info) => {
        port2 = info.port;
        token2 = info.token;
      },
      browserHostHandler: handler,
      apiHandler: handler,
      mcpHandler: handler,
    });
    const base2 = `http://127.0.0.1:${port2}`;
    const auth2 = { authorization: `Bearer ${token2}` };

    expect((await fetch(`${base2}/ui/sessions/s1`)).status).toBe(404);
    expect(
      (await fetch(`${base2}/v1/unknown`, { headers: auth2 })).status,
    ).toBe(404);

    mode = "error";
    const uiErr = await fetch(`${base2}/ui/sessions/s1`);
    expect(uiErr.status).toBe(500);
    expect(await uiErr.text()).toContain("[redacted]");
    const apiErr = await fetch(`${base2}/v1/boom`, { headers: auth2 });
    expect(apiErr.status).toBe(500);
    expect(await apiErr.text()).toContain("[redacted]");
    const mcpErr = await fetch(`${base2}/mcp`, { headers: auth2 });
    expect(mcpErr.status).toBe(500);
    expect(await mcpErr.text()).toContain("[redacted]");

    mode = "after-headers";
    expect(await (await fetch(`${base2}/ui/sessions/s1`)).text()).toBe(
      "partial",
    );
    expect(
      await (await fetch(`${base2}/v1/partial`, { headers: auth2 })).text(),
    ).toBe("partial");
    expect(await (await fetch(`${base2}/mcp`, { headers: auth2 })).text()).toBe(
      "partial",
    );

    const shutRes = await fetch(`${base2}/v1/daemon/shutdown`, {
      method: "POST",
      headers: auth2,
    });
    expect(shutRes.status).toBe(200);
    expect(shutdown2).toHaveBeenCalledOnce();
  });

  it("normalizes Windows stateDir casing, rotates oversized daemon.log, and rejects requests during shutdown before unlinking endpoint.json", async () => {
    if (process.platform === "win32") {
      expect(sameStateDir(stateDir.toLowerCase(), stateDir.toUpperCase())).toBe(
        true,
      );
    } else {
      expect(sameStateDir(stateDir, stateDir)).toBe(true);
    }

    const daemonDir = await privateDirectory(stateDir, "swarm-daemon");
    const logfile = join(daemonDir, "daemon.log");
    await writeFile(logfile, "small");
    expect(await rotateDaemonLogIfOversized(logfile, 64)).toBe(false);
    await writeFile(logfile, "x".repeat(128));
    expect(await rotateDaemonLogIfOversized(logfile, 64)).toBe(true);
    expect(await readFile(`${logfile}.1`, "utf8")).toBe("x".repeat(128));

    let boundPort = 0;
    let boundToken = "";
    const readiness = (await serveDaemon(stateDir, {
      onEndpoint: (info) => {
        boundPort = info.port;
        boundToken = info.token;
      },
    })) as (() => Promise<void>) & { beginShutdown?: () => void };
    close = readiness;

    // beginShutdown rejects new requests with 503 while preserving endpoint.json until close() runs
    readiness.beginShutdown?.();
    const res = await fetch(`http://127.0.0.1:${boundPort}/health`, {
      headers: { authorization: `Bearer ${boundToken}` },
    });
    expect(res.status).toBe(503);
    expect(await readPrivate(daemonDir, "endpoint.json")).toBeDefined();

    await readiness();
    close = undefined;
    expect(await readPrivate(daemonDir, "endpoint.json")).toBeUndefined();
  });

  it("enforces beforeShutdown rejection gate on idle timeout and defers signal shutdown until second signal (ARCH-036)", async () => {
    let allowIdle = false;
    const beforeShutdown = vi.fn(({ force }: { force: boolean }) => ({
      accepted: force || allowIdle,
    }));
    const onShutdown = vi.fn();
    close = await serveDaemon(stateDir, {
      env: { IPAB_DAEMON_IDLE_TIMEOUT_MS: "50" },
      beforeShutdown,
      onShutdown,
    });

    await vi.waitFor(() => {
      expect(beforeShutdown).toHaveBeenCalled();
    });
    expect(beforeShutdown).toHaveBeenCalledWith({ force: false });
    expect(onShutdown).not.toHaveBeenCalled();

    allowIdle = true;
    await vi.waitFor(() => {
      expect(onShutdown).toHaveBeenCalledOnce();
    });

    // Signal shutdown handler: first SIGINT negotiates and defers on rejection; second SIGINT forces.
    const diagnostics: string[] = [];
    const onAccepted = vi.fn();
    const onForce = vi.fn();
    const requestShutdown = vi.fn(() =>
      Promise.resolve({
        accepted: false,
        rejectedSessions: [
          {
            sessionId: "sess-cli-1",
            outcome: "rejected",
            appCode: "UNSAVED_WORK",
            appReason: "unsaved draft",
          },
        ],
        timedOutSessions: [],
      }),
    );
    const onSignal = createDaemonSignalShutdownHandler({
      requestShutdown,
      onAccepted,
      onForce,
      onDiagnostic: (text) => diagnostics.push(text),
    });

    onSignal("SIGINT");
    await vi.waitFor(() => {
      expect(requestShutdown).toHaveBeenCalledExactlyOnceWith({ force: false });
      expect(diagnostics).toHaveLength(1);
    });
    expect(diagnostics[0]).toContain("sess-cli-1");
    expect(onAccepted).not.toHaveBeenCalled();
    expect(onForce).not.toHaveBeenCalled();

    onSignal("SIGINT");
    expect(onForce).toHaveBeenCalledOnce();
    expect(onAccepted).not.toHaveBeenCalled();
  });
});
