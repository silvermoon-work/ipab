import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as host from "@ipab/host";
import { createL1WorkbenchClient, L1IpcClient } from "@ipab/host-client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { runCli, type IO, type RunCliOptions } from "../src/cli.js";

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

  it("rejects Trust initialization in a login-service preview", async () => {
    const mem = createMemoryIo();
    expect(
      await runCli(["host", "service-spec", "--init-trust"], mem.io, {}),
    ).not.toBe(0);
    expect(mem.stdout).toEqual([]);
    expect(mem.stderr[0]).toContain("initialize Trust explicitly");
  });
});

describe("ipab managed host CLI", { tags: ["mock"] }, () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const stateDir = path.resolve(".test-work", "managed-host-cli");
  const entry = fileURLToPath(new URL("../src/main.js", import.meta.url));

  it("hands the selected state directory and runtime overrides to installation", async () => {
    const report = {
      manager: "windows-startup",
      registration: "enabled",
      phase: "ready",
      ready: true,
    } as const;
    const install = vi
      .spyOn(host, "installHostService")
      .mockResolvedValue(report);
    const start = vi
      .spyOn(host, "startHostService")
      .mockRejectedValue(new Error("unexpected explicit start"));
    const trustRoot = path.join(stateDir, "public.jwk");
    const nodeBin = process.execPath;
    const env = { IPAB_STATE_DIR: path.join(stateDir, "ignored") };
    const mem = createMemoryIo();
    expect(
      await runCli(
        [
          "host",
          "service-install",
          "--state-dir",
          stateDir,
          "--trust-root",
          trustRoot,
          "--node-bin",
          nodeBin,
          "--json",
        ],
        mem.io,
        env,
      ),
    ).toBe(0);
    expect(install).toHaveBeenCalledExactlyOnceWith({
      stateDir,
      trustRoot,
      nodeBin,
      env,
      managedAccount: userInfo().homedir,
      entry,
    });
    expect(start).not.toHaveBeenCalled();
    expect(JSON.parse(mem.stdout[0]!)).toEqual(report);
  });

  it("renders a remediation from service-start and surfaces pending uninstall", async () => {
    const start = vi.spyOn(host, "startHostService").mockResolvedValue({
      manager: "systemd-user",
      registration: "absent",
      phase: "not-installed",
      ready: false,
      error: {
        code: "NOT_INSTALLED",
        step: "Resume login host",
        remedy: "Run ipab host service-install.",
      },
    });
    const uninstall = vi.spyOn(host, "uninstallHostService").mockResolvedValue({
      manager: "systemd-user",
      registration: "partial",
      phase: "removing",
      ready: false,
    });
    const env = { IPAB_STATE_DIR: stateDir };
    const mem = createMemoryIo();
    expect(await runCli(["host", "service-start"], mem.io, env)).toBe(1);
    expect(await runCli(["host", "service-uninstall"], mem.io, env)).toBe(1);
    expect(mem.stdout).toEqual([
      "systemd-user: not-installed (absent); NOT_INSTALLED: Run ipab host service-install.",
      "systemd-user: removing (partial)",
    ]);
    expect(mem.stderr).toEqual([]);
    for (const operation of [start, uninstall]) {
      expect(operation).toHaveBeenCalledExactlyOnceWith({
        stateDir,
        env,
        managedAccount: userInfo().homedir,
        entry,
      });
    }
  });

  it("propagates the managed generation and its supervised exit code without starting a foreground host", async () => {
    const managed = vi.spyOn(host, "runManagedHost").mockResolvedValue(17);
    const foreground = vi
      .spyOn(host.L1Host.prototype, "start")
      .mockRejectedValue(new Error("unexpected foreground host"));
    const env = { IPAB_STATE_DIR: stateDir };
    const mem = createMemoryIo();
    expect(
      await runCli(
        ["host", "run", "--managed-generation", "generation-7"],
        mem.io,
        env,
      ),
    ).toBe(17);
    expect(managed).toHaveBeenCalledExactlyOnceWith(
      { stateDir, env, managedAccount: userInfo().homedir, entry },
      "generation-7",
    );
    expect(foreground).not.toHaveBeenCalled();
    expect(mem.stdout).toEqual([]);
    expect(mem.stderr).toEqual([]);
  });

  it("prefers managed stop and only uses direct IPC when no login host is registered", async () => {
    const managed = vi
      .spyOn(host, "stopHostService")
      .mockResolvedValue(false)
      .mockResolvedValueOnce(true);
    const ipc = new L1IpcClient({
      endpoint: path.join(stateDir, "unused.sock"),
    });
    const client = createL1WorkbenchClient(ipc);
    const shutdown = vi
      .spyOn(client, "hostShutdown")
      .mockResolvedValue({ stopping: true });
    const env = { IPAB_STATE_DIR: stateDir };

    const stopped = createMemoryIo();
    expect(
      await runCli(["host", "stop"], stopped.io, env, {
        workbenchClient: client,
      }),
    ).toBe(0);
    expect(stopped.stdout).toEqual([
      "Managed L1 host stopped until the next login or service-start.",
    ]);
    expect(shutdown).not.toHaveBeenCalled();

    const direct = createMemoryIo();
    expect(
      await runCli(["host", "stop"], direct.io, env, {
        workbenchClient: client,
      }),
    ).toBe(0);
    expect(direct.stdout).toEqual(["L1 host shutdown requested."]);
    expect(shutdown).toHaveBeenCalledTimes(1);
    expect(managed).toHaveBeenCalledTimes(2);
  });

  it("stops a remote host directly without invoking the local service manager", async () => {
    const managed = vi
      .spyOn(host, "stopHostService")
      .mockRejectedValue(new Error("unexpected local service manager"));
    const client = createL1WorkbenchClient(
      new L1IpcClient({ endpoint: path.join(stateDir, "unused.sock") }),
    );
    const shutdown = vi
      .spyOn(client, "hostShutdown")
      .mockResolvedValue({ stopping: true });
    const withWorkbench: NonNullable<RunCliOptions["withWorkbench"]> = (
      target,
      run,
    ) => {
      expect(target).toEqual({ kind: "remote", name: "shared" });
      return run(client);
    };
    const mem = createMemoryIo();
    expect(
      await runCli(
        ["host", "stop", "--remote", "shared", "--json"],
        mem.io,
        {},
        { withWorkbench },
      ),
    ).toBe(0);
    expect(JSON.parse(mem.stdout[0]!)).toEqual({ stopping: true });
    expect(shutdown).toHaveBeenCalledOnce();
    expect(managed).not.toHaveBeenCalled();
  });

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
