import { describe, expect, it } from "vitest";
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
        "--init-trust",
        "--json",
      ],
      darwinMem.io,
      {},
    );
    expect(darwinCode).toBe(0);
    const darwinJson = JSON.parse(darwinMem.stdout[0]!) as {
      platform: string;
      manager: string;
      runAtLoad: boolean;
      managesIndividualApps: boolean;
      programArguments: string[];
    };
    expect(darwinJson.platform).toBe("darwin");
    expect(darwinJson.manager).toBe("launchd");
    expect(darwinJson.runAtLoad).toBe(true);
    expect(darwinJson.managesIndividualApps).toBe(false);
    expect(darwinJson.programArguments).toContain("--trust-root");
    expect(darwinJson.programArguments).toContain("/Users/alice/root.jwk.json");
    expect(darwinJson.programArguments).toContain("--node-bin");
    expect(darwinJson.programArguments).toContain("/usr/local/bin/node");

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
        "--account",
        ".\\alice",
        "--json",
      ],
      winMem.io,
      {},
    );
    expect(winCode).toBe(0);
    expect(JSON.parse(winMem.stdout[0]!)).toMatchObject({
      platform: "win32",
      manager: "windows-scm",
      serviceAccount: ".\\alice",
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
    expect(badAccMem.stderr[0]).toContain("LocalSystem");
  });
});
