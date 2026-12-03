import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { join, resolve } from "node:path";
import type * as ChildProcess from "node:child_process";
import { daemonResponsive, ensureDaemon, serveDaemon } from "../src/daemon.js";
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

    await expect(serveDaemon(stateDir, { port: 70000 })).rejects.toThrow();

    let boundPort = 0;
    close = await serveDaemon(stateDir, {
      onListen: (info) => {
        boundPort = info.port;
      },
    });
    const base = `http://127.0.0.1:${boundPort}`;
    expect((await fetch(`${base}/`, { method: "HEAD" })).status).toBe(200);
    expect((await fetch(`${base}/api/status`, { method: "HEAD" })).status).toBe(
      200,
    );
    expect((await fetch(`${base}/forbidden`)).status).toBe(403);
    await expect(serveDaemon(stateDir, { port: boundPort })).rejects.toThrow(
      "already in use",
    );
  });
});
