import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import * as host from "@ipab/host";
import { describe, expect, it, vi } from "vitest";
import { runCli, type IO } from "../src/cli.js";

function createMemoryIo(): {
  io: IO;
  stdout: string[];
  stderr: string[];
} {
  const stdout: string[] = [];
  const stderr: string[] = [];
  return {
    io: {
      out: (line: string) => {
        stdout.push(line);
      },
      err: (line: string) => {
        stderr.push(line);
      },
      tty: false,
      confirm: () => Promise.resolve(false),
    },
    stdout,
    stderr,
  };
}

describe("ipab host service-spec CLI", { tags: ["unit"] }, () => {
  it("does not create registration or state during preview, status or idempotent uninstall", async () => {
    const directory = await mkdtemp(path.join(tmpdir(), "ipab-hosting-"));
    const user = path.join(directory, "user");
    const state = path.join(directory, "uninitialized");
    await mkdir(user);
    const env = {
      ...process.env,
      LOCALAPPDATA: user,
      XDG_STATE_HOME: user,
      HOME: user,
    };
    try {
      for (const command of [
        "service-spec",
        "service-status",
        "service-uninstall",
      ]) {
        const mem = createMemoryIo();
        expect(
          await runCli(
            ["host", command, "--state-dir", state, "--json"],
            mem.io,
            env,
          ),
        ).toBe(0);
        expect(JSON.parse(mem.stdout[0]!)).toMatchObject(
          command === "service-spec"
            ? { preview: true }
            : { registration: "absent", phase: "not-installed", ready: false },
        );
      }
      expect(await readdir(directory)).toEqual(["user"]);
      expect(await readdir(user)).toEqual([]);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  });

  it("exposes read-only `ipab host service-spec` CLI command with JSON and human modes", async () => {
    const darwinMem = createMemoryIo();
    const darwinCode = await runCli(
      [
        "host",
        "service-spec",
        "--platform",
        "darwin",
        "--state-dir",
        "/Users/alice/.ipab",
        "--exec-path",
        "/usr/local/bin/ipab",
        "--trust-root",
        "/Users/alice/root.jwk.json",
        "--node-bin",
        "/usr/local/bin/node",
        "--json",
      ],
      darwinMem.io,
      {},
    );
    expect(darwinCode).toBe(0);
    const darwinJson = JSON.parse(darwinMem.stdout[0]!) as {
      platform: string;
      manager: string;
      schemaVersion: number;
      preview: boolean;
      content: string;
      managesIndividualApps: boolean;
      programArguments: string[];
    };
    expect(darwinJson.platform).toBe("darwin");
    expect(darwinJson.manager).toBe("launchd");
    expect(darwinJson.schemaVersion).toBe(2);
    expect(darwinJson.preview).toBe(true);
    expect(darwinJson.content).toContain("<key>RunAtLoad</key><true/>");
    expect(darwinJson.managesIndividualApps).toBe(false);
    expect(darwinJson.programArguments).toContain("--trust-root");
    expect(darwinJson.programArguments).toContain(
      process.platform === "darwin"
        ? "/Users/alice/root.jwk.json"
        : "<TARGET_TRUST_ROOT>",
    );
    expect(darwinJson.programArguments).toContain("--node-bin");
    expect(darwinJson.programArguments).toContain(
      process.platform === "darwin"
        ? "/usr/local/bin/node"
        : "<TARGET_NODE_BIN>",
    );

    const linuxMem = createMemoryIo();
    const linuxCode = await runCli(
      [
        "host",
        "service-spec",
        "--platform",
        "linux",
        "--state-dir",
        "/home/alice/.ipab",
      ],
      linuxMem.io,
      {},
    );
    expect(linuxCode).toBe(0);
    expect(linuxMem.stdout[0]).toContain("Restart=on-failure");
    expect(linuxMem.stdout[0]).toContain("KillMode=mixed");

    const winMem = createMemoryIo();
    const winCode = await runCli(
      [
        "host",
        "service-spec",
        "--platform",
        "win32",
        "--state-dir",
        "C:\\Users\\alice\\.ipab",
        "--json",
      ],
      winMem.io,
      {},
    );
    expect(winCode).toBe(0);
    expect(JSON.parse(winMem.stdout[0]!)).toMatchObject({
      platform: "win32",
      manager: "windows-startup",
      targetKind: "winexe",
      trigger: "current-user-logon",
    });

    const badAccMem = createMemoryIo();
    const badAccCode = await runCli(
      [
        "host",
        "service-spec",
        "--platform",
        "win32",
        "--state-dir",
        "C:\\Users\\alice\\.ipab",
        "--account",
        "LocalSystem",
      ],
      badAccMem.io,
      {},
    );
    expect(badAccCode).not.toBe(0);
    expect(badAccMem.stderr[0]).toContain("--account was removed");
  });
});

describe("ipab host service-status CLI", { tags: ["mock"] }, () => {
  it("reports nonzero for pending and timed-out stops and zero only after exit", async () => {
    const report = vi.spyOn(host, "inspectHostService");
    try {
      for (const [phase, exitCode] of [
        ["stopping", 1],
        ["failed", 1],
        ["stopped", 0],
        ["removing", 1],
      ] as const) {
        const status = {
          manager: "systemd-user",
          registration: "enabled",
          ready: false,
          phase,
          ...(phase === "failed"
            ? {
                error: {
                  code: "STOP_TIMEOUT",
                  step: "Wait for managed host exit",
                  remedy: "Retry.",
                },
              }
            : {}),
        } as const;
        report.mockResolvedValueOnce(status);
        const mem = createMemoryIo();
        expect(
          await runCli(["host", "service-status", "--json"], mem.io, {}),
        ).toBe(exitCode);
        expect(JSON.parse(mem.stdout[0]!)).toEqual(status);
      }
    } finally {
      report.mockRestore();
    }
  });
});
