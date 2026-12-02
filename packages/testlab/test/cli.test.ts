import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { promisify } from "node:util";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { runCli, type services, type CliIO } from "../src/cli.js";
import { Testlab, type LabOptions, type LabState } from "../src/lab.js";
import { prepare } from "../src/prepare.js";
import type { Runner } from "../src/process.js";

const state: LabState = {
  version: 1,
  runId: "a".repeat(32),
  image: "ipab-testlab:local",
  topology: { clients: ["a"], networks: {} },
};
let dir: string;
beforeEach(async () => {
  await mkdir(".test-work", { recursive: true });
  dir = await mkdtemp(resolve(".test-work", "cli-"));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function fixture() {
  let out = "",
    err = "";
  const io: CliIO = {
    out: (text) => {
      out += text;
    },
    err: (text) => {
      err += text;
    },
  };
  const lab = new Testlab(state, {
    runner: () => Promise.resolve({ exitCode: 0, stdout: "", stderr: "" }),
  });
  const exec = vi.spyOn(lab, "exec").mockResolvedValue({
    exitCode: 23,
    stdout: "result",
    stderr: "diagnostic",
  });
  const ipab = vi
    .spyOn(lab, "ipab")
    .mockResolvedValue({ exitCode: 0, stdout: "version", stderr: "" });
  const copy = vi.spyOn(lab, "copy").mockResolvedValue();
  const down = vi.spyOn(lab, "down").mockResolvedValue();
  const deps: typeof services = {
    registry: vi.fn().mockResolvedValue("https://registry.example/"),
    prepare: vi.fn().mockResolvedValue({ image: "ipab-testlab:local" }),
    up: vi.fn(async (_topology: unknown, options?: LabOptions) => {
      await options?.onCreate?.(state);
      return lab;
    }),
    attach: vi.fn(() => lab),
  };
  return {
    io,
    deps,
    lab,
    exec,
    ipab,
    copy,
    down,
    output: () => ({ out, err }),
    clear: () => {
      out = "";
      err = "";
    },
  };
}

describe("human and machine CLI contracts", { tags: ["mock"] }, () => {
  test.each(
    [
      [],
      ["--help"],
      ["-h"],
      ["help", "up"],
      ["exec", "--help"],
      ["ipab", "-h"],
      ["prepare", "--help"],
      ["copy", "--help"],
      ["down", "--help"],
    ].map((args) => ({ args })),
  )("shows useful help $args", async ({ args }) => {
    const f = fixture();
    expect(await runCli(args, f.io, f.deps)).toBe(0);
    expect(f.output().out).toContain("Usage:");
    expect(f.output().err).toBe("");
  });

  test.each(
    [
      ["unknown"],
      ["help", "unknown"],
      ["up"],
      ["exec", "a"],
      ["down", "--", "unexpected"],
      ["copy", "a"],
      ["exec", "a", "--image", "x", "--", "true"],
      ["down", "--timeout", "1"],
      ["down", "--startup-timeout", "1"],
      ["prepare", "--state", "x"],
      ["--unknown"],
    ].map((args) => ({ args })),
  )("returns actionable nonzero errors $args", async ({ args }) => {
    const f = fixture();
    expect(await runCli(args, f.io, f.deps)).toBe(1);
    expect(f.output().out).toBe("");
    expect(f.output().err).toMatch(/Error:/);
  });

  test("prepares explicitly and never mixes progress into JSON stdout", async () => {
    const f = fixture();
    expect(
      await runCli(
        ["prepare", "--image", "test:local", "--json"],
        f.io,
        f.deps,
      ),
    ).toBe(0);
    expect(f.deps.prepare).toHaveBeenCalledWith({
      image: "test:local",
      registry: "https://registry.example/",
      diagnostic: f.io.err,
    });
    expect(JSON.parse(f.output().out)).toEqual({
      version: 1,
      image: "ipab-testlab:local",
    });
    expect(f.output().err).toContain("Preparing");
  });

  test("persists an exclusive startup intent and executes opaque tails against that run", async () => {
    const f = fixture();
    const topology = join(dir, "topology.json"),
      receipt = join(dir, "run.json");
    await writeFile(topology, JSON.stringify(state.topology));
    expect(
      await runCli(
        [
          "up",
          topology,
          "--state",
          receipt,
          "--json",
          "--image",
          "test:local",
          "--startup-timeout",
          "45000",
        ],
        f.io,
        f.deps,
      ),
    ).toBe(0);
    expect(f.deps.up).toHaveBeenCalledWith(
      state.topology,
      expect.objectContaining({
        image: "test:local",
        startupTimeout: 45_000,
      }),
    );
    expect(JSON.parse(await readFile(receipt, "utf8"))).toEqual(state);
    f.clear();
    expect(
      await runCli(
        [
          "exec",
          "a",
          "--state",
          receipt,
          "--json",
          "--timeout",
          "500",
          "--",
          "node",
          "--help",
          ";",
        ],
        f.io,
        f.deps,
      ),
    ).toBe(23);
    expect(f.exec).toHaveBeenCalledWith("a", ["node", "--help", ";"], {
      timeout: 500,
    });
    expect(JSON.parse(f.output().out)).toEqual({
      version: 1,
      exitCode: 23,
      stdout: "result",
      stderr: "diagnostic",
    });
    expect(f.output().err).toBe("");
    f.clear();
    expect(
      await runCli(
        ["exec", "a", "--state", receipt, "--", "false"],
        f.io,
        f.deps,
      ),
    ).toBe(23);
    expect(f.output()).toEqual({ out: "result", err: "diagnostic" });
    f.clear();
    expect(
      await runCli(
        ["ipab", "a", "--state", receipt, "--", "--version"],
        f.io,
        f.deps,
      ),
    ).toBe(0);
    expect(f.output().out).toBe("version");
    expect(
      await runCli(
        ["copy", "a", "/home/lab/a", "a", "/home/lab/b", "--state", receipt],
        f.io,
        f.deps,
      ),
    ).toBe(0);
    expect(f.copy).toHaveBeenCalledWith("a", "/home/lab/a", "a", "/home/lab/b");
    expect(
      await runCli(["down", "--state", receipt, "--json"], f.io, f.deps),
    ).toBe(0);
    expect(f.down).toHaveBeenCalledOnce();
    f.clear();
    expect(
      await runCli(["up", topology, "--state", receipt], f.io, f.deps),
    ).toBe(1);
    expect(f.output().err).toContain("EEXIST");
    expect(f.deps.up).toHaveBeenCalledTimes(1);
  });

  test("reports bad state, infrastructure errors and raw thrown values", async () => {
    const f = fixture();
    expect(await runCli(["down", "--json", "--state", dir], f.io, f.deps)).toBe(
      1,
    );
    expect(JSON.parse(f.output().err)).toMatchObject({
      error: { code: "TESTLAB_ERROR" },
    });
    f.clear();
    f.deps.registry = vi.fn().mockRejectedValue("registry failure");
    expect(await runCli(["prepare"], f.io, f.deps)).toBe(1);
    expect(f.output().err).toContain("registry failure");
  });

  test("rejects duplicate topology keys and accepts YAML topology", async () => {
    const f = fixture();
    const topology = join(dir, "topology.yaml");
    const receipt = join(dir, "run.json");
    await writeFile(topology, "clients: [a]\nclients: [b]\nnetworks: {}\n");
    expect(
      await runCli(["up", topology, "--state", receipt], f.io, f.deps),
    ).toBe(1);
    expect(f.output().err).toContain("Invalid topology");
    expect(f.deps.up).not.toHaveBeenCalled();
    await writeFile(topology, "clients: [a]\nnetworks: {}\n");
    expect(
      await runCli(["up", topology, "--state", receipt], f.io, f.deps),
    ).toBe(0);
    f.io.input = () => Promise.resolve("输入\n");
    expect(
      await runCli(
        ["exec", "a", "--state", receipt, "--", "cat"],
        f.io,
        f.deps,
      ),
    ).toBe(23);
    expect(f.exec).toHaveBeenLastCalledWith("a", ["cat"], {
      timeout: 30_000,
      stdin: "输入\n",
    });
  });

  test("preparation uses exact manifest versions and ephemeral active registry secret", async () => {
    await writeFile(join(dir, ".node-version"), "26.14.0\n");
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ packageManager: "pnpm@11.28.12" }),
    );
    const runner = vi
      .fn<Runner>()
      .mockResolvedValue({ exitCode: 0, stdout: "", stderr: "" });
    expect(
      await prepare({
        root: dir,
        registry: "https://mirror.example/npm/",
        runner,
      }),
    ).toEqual({ image: "ipab-testlab:local" });
    const [args, options] = runner.mock.calls[0]!;
    expect(args).toContain("NODE_VERSION=26.14.0");
    expect(args).toContain("PNPM_VERSION=11.28.12");
    const firstTlsNonce = args.find((arg) => arg.startsWith("TLS_NONCE="));
    expect(firstTlsNonce).toBeDefined();
    expect(args).toContain("id=registry,env=IPAB_TESTLAB_REGISTRY");
    expect(args.join(" ")).not.toContain("mirror.example");
    expect(options?.env?.IPAB_TESTLAB_REGISTRY).toBe(
      "https://mirror.example/npm/",
    );
    for (const registry of ["ftp://invalid", "https://user:secret@example.com"])
      await expect(prepare({ root: dir, registry, runner })).rejects.toThrow(
        "Registry",
      );
    await prepare({
      registry: "https://example.com",
      runner,
      diagnostic: () => {},
    });
    const nextTlsNonce = runner.mock.calls
      .at(-1)![0]
      .find((arg) => arg.startsWith("TLS_NONCE="));
    expect(nextTlsNonce).toBeDefined();
    expect(nextTlsNonce).not.toBe(firstTlsNonce);
    await writeFile(join(dir, ".node-version"), "latest");
    await expect(
      prepare({ root: dir, registry: "https://example.com", runner }),
    ).rejects.toThrow("exact Node");
  });
});

test(
  "built executable provides help and nonzero syntax errors",
  { tags: ["release-e2e"] },
  async () => {
    const run = promisify(execFile);
    const result = await run(process.execPath, ["dist/bin.js", "--help"]);
    expect(result.stdout).toContain("IPAB Testlab");
    expect(result.stderr).toBe("");
    await expect(
      run(process.execPath, ["dist/bin.js", "unknown"]),
    ).rejects.toMatchObject({ code: 1 });
  },
);
