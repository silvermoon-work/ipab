import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import type * as ChildProcess from "node:child_process";
import { request as httpRequest } from "node:http";
import {
  daemonEndpoint,
  daemonResponsive,
  ensureDaemon,
  openLoopbackUrl,
  serveDaemon,
} from "../src/daemon.js";
import {
  privateDirectory,
  readPrivate,
  writePrivate,
} from "../src/swarm-files.js";
import type * as Identity from "../src/identity.js";
import * as privateFiles from "../src/swarm-files.js";

const mocks = vi.hoisted(() => ({ spawn: vi.fn<typeof ChildProcess.spawn>() }));
vi.mock("node:child_process", async (original) => ({
  ...(await original<typeof ChildProcess>()),
  spawn: mocks.spawn,
}));
vi.mock("../src/identity.js", async (original) => {
  const identity = await original<typeof Identity>();
  return { ...identity, secureNew: identity.protectedPath };
});

describe("on-demand daemon lifecycle", { tags: ["release-e2e"] }, () => {
  let stateDir: string;
  let close: (() => Promise<void>) | undefined;
  beforeEach(async () => {
    vi.clearAllMocks();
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
  it("launches one detached manager for concurrent callers, preserves environment and reuses a responsive daemon", async () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 999,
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
  });
  it.each(["error", "exit"] as const)(
    "surfaces child %s and preserves the log for recovery",
    async (event) => {
      const child = Object.assign(new EventEmitter(), {
        pid: 999,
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
      expect(await readFile(logfile, "utf8")).toBe("existing diagnostics\n");
    },
  );
  it("reports startup timeout and stops only the child it launched", async () => {
    const child = Object.assign(new EventEmitter(), {
      pid: 999,
      exitCode: null,
      signalCode: null,
      unref: vi.fn(),
      kill: vi.fn(),
    });
    mocks.spawn.mockReturnValue(child as unknown as ChildProcess.ChildProcess);
    const now = Date.now();
    vi.spyOn(Date, "now")
      .mockReturnValueOnce(now)
      .mockReturnValue(now + 20_000);
    await expect(ensureDaemon(stateDir, {})).rejects.toThrow("Timed out");
    expect(child.kill).toHaveBeenCalledOnce();
  });
  it("retries a stale endpoint when its process is no longer responsive", async () => {
    close = await serveDaemon(stateDir);
    const directory = join(stateDir, "swarm-daemon");
    const endpoint = await readPrivate(directory, "endpoint.json");
    await close();
    close = undefined;
    await writePrivate(directory, "endpoint.json", endpoint);
    expect(await daemonResponsive(stateDir)).toBe(false);
  });
});

function rawLoopbackRequest(
  port: number,
  options: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    setHost?: boolean;
  },
): Promise<{ status: number; body: string; headers: Record<string, unknown> }> {
  return new Promise((accept, reject) => {
    const req = httpRequest(
      {
        host: "127.0.0.1",
        port,
        method: options.method ?? "GET",
        path: options.path,
        headers: options.headers,
        setHost: options.setHost,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          accept({
            status: res.statusCode ?? 0,
            body: Buffer.concat(chunks).toString("utf8"),
            headers: res.headers,
          });
        });
      },
    );
    req.on("error", reject);
    req.end();
  });
}

describe(
  "daemon HTTP endpoints, validation, and lifecycle mocks",
  { tags: ["mock"] },
  () => {
    let stateDir: string;
    let close: (() => Promise<void>) | undefined;
    beforeEach(async () => {
      vi.clearAllMocks();
      stateDir = resolve(".test-work", `daemon-mock-${randomUUID()}`);
      await mkdir(stateDir, { recursive: true });
    });
    afterEach(async () => {
      await close?.();
      close = undefined;
      vi.restoreAllMocks();
      await rm(stateDir, { recursive: true, force: true });
    });

    it("serves /, /api/status, and /health with strict Host, Origin, method, and token checks", async () => {
      let listenInfo: { port: number; url: string } | undefined;
      close = await serveDaemon(stateDir, {
        onListen: (info) => {
          listenInfo = info;
        },
      });
      expect(listenInfo).toBeDefined();
      const port = listenInfo!.port;
      const directory = join(stateDir, "swarm-daemon");
      const endpoint = (await readPrivate<{ port: number; token: string }>(
        directory,
        "endpoint.json",
      ))!;

      // daemonEndpoint succeeds on live daemon
      expect(await daemonEndpoint(stateDir)).toEqual({
        pid: process.pid,
        port,
        url: `http://127.0.0.1:${port}/`,
        stateDir,
      });

      // /health requires GET, exact path, and valid Bearer token
      expect(
        (await rawLoopbackRequest(port, { method: "POST", path: "/health" }))
          .status,
      ).toBe(403);
      expect(
        (
          await rawLoopbackRequest(port, {
            path: "/health?foo=1",
            headers: { authorization: `Bearer ${endpoint.token}` },
          })
        ).status,
      ).toBe(403);
      expect((await rawLoopbackRequest(port, { path: "/health" })).status).toBe(
        403,
      );

      // GET and HEAD on / and /api/status with 127.0.0.1 and localhost Host/Origin
      const htmlGet = await rawLoopbackRequest(port, {
        path: "/",
        headers: {
          host: `127.0.0.1:${port}`,
          origin: `http://127.0.0.1:${port}`,
        },
      });
      expect(htmlGet.status).toBe(200);
      expect(htmlGet.body).toContain("<!doctype html>");

      const htmlHead = await rawLoopbackRequest(port, {
        method: "HEAD",
        path: "/",
        headers: {
          host: `localhost:${port}`,
          origin: `http://localhost:${port}`,
        },
      });
      expect(htmlHead.status).toBe(200);
      expect(htmlHead.body).toBe("");

      const statusGet = await rawLoopbackRequest(port, {
        path: "/api/status",
        headers: { host: `localhost:${port}` },
      });
      expect(statusGet.status).toBe(200);
      expect(JSON.parse(statusGet.body)).toMatchObject({
        v: 1,
        pid: process.pid,
        stateDir,
      });

      const statusHead = await rawLoopbackRequest(port, {
        method: "HEAD",
        path: "/api/status",
        headers: { host: `127.0.0.1:${port}` },
      });
      expect(statusHead.status).toBe(200);
      expect(statusHead.body).toBe("");

      // Invalid Host or Origin -> 403
      expect(
        (
          await rawLoopbackRequest(port, {
            path: "/api/status",
            headers: { host: "evil.example:80" },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await rawLoopbackRequest(port, {
            path: "/api/status",
            headers: {
              host: `127.0.0.1:${port}`,
              origin: "http://evil.example",
            },
          })
        ).status,
      ).toBe(403);

      // Disallowed method on /api/status -> 405
      const postRes = await rawLoopbackRequest(port, {
        method: "POST",
        path: "/api/status",
        headers: { host: `127.0.0.1:${port}` },
      });
      expect(postRes.status).toBe(405);

      // Unknown path -> 403
      expect(
        (
          await rawLoopbackRequest(port, {
            path: "/unknown",
            headers: { host: `127.0.0.1:${port}` },
          })
        ).status,
      ).toBe(403);

      // Custom status callback redacts daemon token
      await close();
      close = undefined;
      let leakedToken = "";
      close = await serveDaemon(stateDir, {
        status: () => ({
          v: 1,
          pid: process.pid,
          stateDir,
          startedAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
          uiUrl: "http://127.0.0.1:1/",
          listen: "lan",
          syncInterval: 60,
          swarms: [],
          logs: [
            {
              seq: 1,
              time: new Date().toISOString(),
              swarm: null,
              message: `leak:${leakedToken}`,
            },
          ],
        }),
      });
      const ep2 = (await readPrivate<{ port: number; token: string }>(
        directory,
        "endpoint.json",
      ))!;
      leakedToken = ep2.token;
      const redacted = await rawLoopbackRequest(ep2.port, {
        path: "/api/status",
        headers: { host: `127.0.0.1:${ep2.port}` },
      });
      expect(redacted.status).toBe(200);
      expect(redacted.body).toContain("leak:[redacted]");
      expect(redacted.body).not.toContain(ep2.token);
    });

    it("rejects invalid ports and EADDRINUSE collisions in serveDaemon", async () => {
      await expect(serveDaemon(stateDir, { port: -1 })).rejects.toThrow(
        "Daemon UI port",
      );
      await expect(serveDaemon(stateDir, { port: 70000 })).rejects.toThrow(
        "Daemon UI port",
      );
      await expect(serveDaemon(stateDir, { port: 1.5 })).rejects.toThrow(
        "Daemon UI port",
      );

      let port = 0;
      close = await serveDaemon(stateDir, {
        onListen: (info) => {
          port = info.port;
        },
      });
      // writePrivate failure closes listening server before rethrowing
      const writeSpy = vi
        .spyOn(privateFiles, "writePrivate")
        .mockRejectedValueOnce(new Error("disk full"));
      await expect(serveDaemon(stateDir)).rejects.toThrow("disk full");
      writeSpy.mockRestore();

      const otherDir = resolve(".test-work", `daemon-conflict-${randomUUID()}`);
      await mkdir(otherDir, { recursive: true });
      try {
        await expect(serveDaemon(otherDir, { port })).rejects.toThrow(
          "already in use",
        );
      } finally {
        await rm(otherDir, { recursive: true, force: true });
      }
    });

    it("validates daemonEndpoint error, mismatch, timeout, and non-network failure paths", async () => {
      expect(await daemonEndpoint(stateDir)).toBeNull();
      const directory = await privateDirectory(stateDir, "swarm-daemon");
      for (const bad of [
        { pid: 0, port: 80, token: "a".repeat(64) },
        { pid: 1, port: 0, token: "a".repeat(64) },
        { pid: 1, port: 65536, token: "a".repeat(64) },
        { pid: 1, port: 80, token: "short" },
      ]) {
        await writePrivate(directory, "endpoint.json", bad);
        await expect(daemonEndpoint(stateDir)).rejects.toThrow(
          "Invalid daemon endpoint",
        );
      }

      // ENOENT vs EACCES from readPrivate
      const read = vi.spyOn(privateFiles, "readPrivate");
      read.mockRejectedValueOnce(
        Object.assign(new Error("gone"), { code: "ENOENT" }),
      );
      expect(await daemonEndpoint(stateDir)).toBeNull();
      read.mockRejectedValueOnce(
        Object.assign(new Error("denied"), { code: "EACCES" }),
      );
      await expect(daemonEndpoint(stateDir)).rejects.toThrow("denied");
      read.mockRestore();

      // fetch returning non-ok, wrong payload, TimeoutError, TypeError, and unexpected error
      await writePrivate(directory, "endpoint.json", {
        pid: process.pid,
        port: 12345,
        token: "b".repeat(64),
      });
      const fetchSpy = vi.spyOn(globalThis, "fetch");
      fetchSpy.mockResolvedValueOnce(new Response("no", { status: 403 }));
      expect(await daemonEndpoint(stateDir)).toBeNull();
      fetchSpy.mockResolvedValueOnce(
        new Response(JSON.stringify({ pid: process.pid + 1, stateDir })),
      );
      expect(await daemonEndpoint(stateDir)).toBeNull();
      fetchSpy.mockRejectedValueOnce(
        Object.assign(new Error("timed out"), { name: "TimeoutError" }),
      );
      expect(await daemonEndpoint(stateDir)).toBeNull();
      fetchSpy.mockRejectedValueOnce(new TypeError("connect refused"));
      expect(await daemonEndpoint(stateDir)).toBeNull();
      fetchSpy.mockRejectedValueOnce(new RangeError("unexpected"));
      await expect(daemonEndpoint(stateDir)).rejects.toThrow("unexpected");
    });

    it("enforces loopback-only URLs in openLoopbackUrl and spawns detached opener", () => {
      expect(() => {
        openLoopbackUrl("https://example.com/");
      }).toThrow("non-loopback");
      expect(() => {
        openLoopbackUrl("http://127.0.0.1:8080/evil");
      }).toThrow("non-loopback");
      const child = { unref: vi.fn() };
      mocks.spawn.mockReturnValue(
        child as unknown as ChildProcess.ChildProcess,
      );
      openLoopbackUrl("http://127.0.0.1:8080/");
      expect(mocks.spawn).toHaveBeenCalledOnce();
      expect(child.unref).toHaveBeenCalledOnce();
    });

    it("covers ensureDaemon reuse, spawn success, signal exit, existing log, and timeout", async () => {
      const child = Object.assign(new EventEmitter(), {
        pid: 1234,
        exitCode: null,
        signalCode: null,
        unref: vi.fn(),
        kill: vi.fn(),
      });
      mocks.spawn.mockImplementationOnce(() => {
        setImmediate(() => {
          void serveDaemon(stateDir).then((stop) => {
            close = stop;
          });
        });
        return child as unknown as ChildProcess.ChildProcess;
      });
      const diagnostic = vi.fn();
      await Promise.all([
        ensureDaemon(stateDir, { TEST_VAR: "1" }, diagnostic),
        ensureDaemon(stateDir, { TEST_VAR: "1" }, diagnostic),
      ]);
      expect(diagnostic).toHaveBeenCalledWith(
        expect.stringContaining("background"),
      );
      // Already responsive -> returns immediately without spawning again
      await ensureDaemon(stateDir, {});
      expect(mocks.spawn).toHaveBeenCalledOnce();

      await close?.();
      close = undefined;

      // Child emits spawn error
      const errChild = Object.assign(new EventEmitter(), {
        pid: 1233,
        exitCode: null,
        signalCode: null,
        unref: vi.fn(),
        kill: vi.fn(),
      });
      mocks.spawn.mockImplementationOnce(() => {
        setImmediate(() => errChild.emit("error", new Error("spawn EACCES")));
        return errChild as unknown as ChildProcess.ChildProcess;
      });
      await expect(ensureDaemon(stateDir, {})).rejects.toThrow("spawn EACCES");

      // Child exits with non-zero code and already-exited status (skips kill)
      const exitChild = Object.assign(new EventEmitter(), {
        pid: 1234,
        exitCode: 2,
        signalCode: null,
        unref: vi.fn(),
        kill: vi.fn(),
      });
      mocks.spawn.mockImplementationOnce(() => {
        setImmediate(() => exitChild.emit("exit", 2));
        return exitChild as unknown as ChildProcess.ChildProcess;
      });
      await expect(ensureDaemon(stateDir, {})).rejects.toThrow("exit 2");
      expect(exitChild.kill).not.toHaveBeenCalled();

      // Child exits with null code (signal) and existing log file is preserved
      const logfile = join(stateDir, "swarm-daemon", "daemon.log");
      await writeFile(logfile, "old log\n");
      const signalChild = Object.assign(new EventEmitter(), {
        pid: 1235,
        exitCode: null,
        signalCode: null,
        unref: vi.fn(),
        kill: vi.fn(),
      });
      mocks.spawn.mockImplementationOnce(() => {
        setImmediate(() => signalChild.emit("exit", null));
        return signalChild as unknown as ChildProcess.ChildProcess;
      });
      await expect(ensureDaemon(stateDir, {})).rejects.toThrow("signal");
      expect(await readFile(logfile, "utf8")).toBe("old log\n");

      // Timeout path
      const stuckChild = Object.assign(new EventEmitter(), {
        pid: 1236,
        exitCode: null,
        signalCode: null,
        unref: vi.fn(),
        kill: vi.fn(),
      });
      mocks.spawn.mockReturnValueOnce(
        stuckChild as unknown as ChildProcess.ChildProcess,
      );
      const now = Date.now();
      vi.spyOn(Date, "now")
        .mockReturnValueOnce(now)
        .mockReturnValue(now + 20_000);
      await expect(ensureDaemon(stateDir, {})).rejects.toThrow("Timed out");
      expect(stuckChild.kill).toHaveBeenCalledOnce();
    });
  },
);
