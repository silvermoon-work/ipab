import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { describe, expect, test, vi } from "vitest";
import {
  Testlab,
  IMAGE_LABEL,
  OWNER_LABEL,
  type LabState,
} from "../src/lab.js";
import { timeoutMs, waitFor, type Runner } from "../src/process.js";

const state: LabState = {
  version: 1,
  runId: "a".repeat(32),
  image: "ipab-testlab:local",
  topology: {
    clients: ["a", "b", "c"],
    networks: {
      lan: { clients: ["a", "b"] },
      overlay: { clients: ["b", "c"] },
    },
  },
};
const ok = (stdout = "") => ({ exitCode: 0, stdout, stderr: "" });
function fixture() {
  let run = state.runId;
  const resources = {
    container: new Set<string>(),
    network: new Set<string>(),
  };
  let response = { exitCode: 0, stdout: "", stderr: "" };
  const runner = vi.fn<Runner>(async (argv) => {
    await Promise.resolve();
    if (argv[0] === "image") return ok("1\n");
    if (argv[0] === "create") {
      const name = argv[argv.indexOf("--name") + 1]!;
      run = argv[argv.indexOf("--label") + 1]!.split("=")[1]!;
      resources.container.add(name);
    }
    if (argv[0] === "network" && argv[1] === "create")
      resources.network.add(argv.at(-1)!);
    if ((argv[0] === "container" || argv[0] === "network") && argv[1] === "ls")
      return ok([...resources[argv[0]]].join("\n"));
    if (argv[1] === "inspect")
      return ok(argv[3]?.includes("IPAddress") ? "172.20.0.2\n" : `${run}\n`);
    if ((argv[0] === "container" || argv[0] === "network") && argv[1] === "rm")
      resources[argv[0]].delete(argv.at(-1)!);
    if (argv[0] === "exec") return ok(JSON.stringify(response));
    return ok();
  });
  const lab = new Testlab(state, { runner, timeout: 100 });
  return {
    lab,
    runner,
    resources,
    result: (value: typeof response) => {
      response = value;
    },
  };
}

describe("Docker lifecycle and command contract", { tags: ["mock"] }, () => {
  test("creates internal bridges and nonforwarding clients then scopes cleanup", async () => {
    const f = fixture();
    const created = vi
      .fn<(state: LabState) => Promise<void>>()
      .mockResolvedValue();
    const lab = await Testlab.up(state.topology, {
      runner: f.runner,
      onCreate: created,
    });
    expect(created).toHaveBeenCalledWith(lab.state);
    const calls = f.runner.mock.calls.map(([argv]) => argv);
    expect(
      calls.filter((args) => args[0] === "network" && args[1] === "create"),
    ).toHaveLength(2);
    for (const args of calls.filter(
      (args) => args[1] === "create" && args[0] === "network",
    ))
      expect(args).toContain("--internal");
    for (const args of calls.filter((args) => args[0] === "create")) {
      expect(args).toContain("--pull=never");
      expect(args).toContain("net.ipv4.ip_forward=0");
      expect(args).toContain("--cap-drop");
      expect(args).not.toContain("--privileged");
      expect(args).not.toContain("--publish");
    }
    expect(calls.some((args) => args.includes("prune"))).toBe(false);
    await lab.down();
    await lab.down();
    expect(f.resources.container.size + f.resources.network.size).toBe(0);

    const isolated = fixture();
    await Testlab.up(
      { clients: ["solo"], networks: {} },
      { runner: isolated.runner },
    );
    const createSolo = isolated.runner.mock.calls.find(
      ([args]) => args[0] === "create",
    )?.[0];
    expect(createSolo).toContain("--network");
    expect(createSolo).toContain("none");
  });

  test("passes opaque argv, stdin/env/cwd and retains nonzero command results", async () => {
    const f = fixture();
    expect(() =>
      Object.assign(f.lab.state, { runId: "b".repeat(32) }),
    ).toThrow();
    f.result({ exitCode: 42, stdout: "primary\n", stderr: "diagnostic\n" });
    const argv = [
      "node",
      "-e",
      "process.exit(42)",
      "$(touch /bad)",
      "--help",
      ";",
    ];
    expect(
      await f.lab.exec("a", argv, {
        stdin: "hello",
        cwd: "/home/lab",
        env: { EXAMPLE: "quoted = text" },
        timeout: 500,
      }),
    ).toEqual({ exitCode: 42, stdout: "primary\n", stderr: "diagnostic\n" });
    const [args, options] = f.runner.mock.calls.at(-1)!;
    expect(JSON.parse(args.at(-1)!)).toEqual({
      argv,
      timeout: 500,
      cwd: "/home/lab",
      env: { EXAMPLE: "quoted = text" },
    });
    expect(options).toEqual({ timeout: 5_500, stdin: "hello" });
    await f.lab.ipab("a", ["--json", "pin", "list"]);
    expect(JSON.parse(f.runner.mock.calls.at(-1)![0].at(-1)!)).toMatchObject({
      argv: [
        "node",
        "/workspace/apps/cli/dist/main.js",
        "--json",
        "pin",
        "list",
      ],
    });
  });

  test("supports file transfer and network addresses", async () => {
    const f = fixture();
    await f.lab.copy(
      "a",
      "/home/lab/request.json",
      "b",
      "/home/lab/request.json",
    );
    expect(
      f.runner.mock.calls.filter(([args]) => args[0] === "exec"),
    ).toHaveLength(2);
    expect(await f.lab.address("a", "lan")).toBe("172.20.0.2");
    await expect(f.lab.address("c", "lan")).rejects.toThrow("not on network");
    await expect(
      f.lab.copy("a", "/etc/passwd", "b", "/home/lab/a"),
    ).rejects.toThrow("Copy paths");
    await expect(
      f.lab.copy("a", "/home/lab/../secret", "b", "/home/lab/a"),
    ).rejects.toThrow("Copy paths");
    f.result({ exitCode: 1, stdout: "", stderr: "missing" });
    await expect(
      f.lab.copy("a", "/home/lab/x", "b", "/home/lab/y"),
    ).rejects.toThrow("Copy read failed");
    f.runner
      .mockResolvedValueOnce(ok(state.runId))
      .mockResolvedValueOnce(ok(JSON.stringify(ok())))
      .mockResolvedValueOnce(ok(state.runId))
      .mockResolvedValueOnce(
        ok(JSON.stringify({ exitCode: 1, stdout: "", stderr: "exists" })),
      );
    await expect(
      f.lab.copy("a", "/home/lab/x", "b", "/home/lab/y"),
    ).rejects.toThrow("Copy write failed");
  });

  test("copies host files and directories into a client and rejects unsafe inputs", async () => {
    await mkdir(".test-work", { recursive: true });
    const dir = await mkdtemp(resolve(".test-work", "copy-host-"));
    try {
      const single = join(dir, "hello.txt");
      await writeFile(single, "hello world");

      const f1 = fixture();
      await f1.lab.copyFromHost(single, "a", "/home/lab/hello.txt");
      const execs1 = f1.runner.mock.calls.filter(
        ([args]) => args[0] === "exec",
      );
      expect(execs1).toHaveLength(1);
      expect(JSON.parse(execs1[0]![0].at(-1)!)).toMatchObject({
        argv: ["node", "/opt/testlab/file.mjs", "write", "/home/lab/hello.txt"],
      });
      expect(execs1[0]![1]?.stdin).toBe(
        Buffer.from("hello world").toString("base64"),
      );

      // Nested single file creates parent directory first.
      const f2 = fixture();
      await f2.lab.copyFromHost(single, "a", "/home/lab/nested/hello.txt");
      const execs2 = f2.runner.mock.calls.filter(
        ([args]) => args[0] === "exec",
      );
      expect(execs2).toHaveLength(2);
      expect(JSON.parse(execs2[0]![0].at(-1)!)).toMatchObject({
        argv: ["mkdir", "-p", "/home/lab/nested"],
      });
      expect(JSON.parse(execs2[1]![0].at(-1)!)).toMatchObject({
        argv: [
          "node",
          "/opt/testlab/file.mjs",
          "write",
          "/home/lab/nested/hello.txt",
        ],
      });

      // Directory tree: single mkdir -p for all unique dirs, then write each file.
      const tree = join(dir, "app");
      await mkdir(join(tree, "sub"), { recursive: true });
      await writeFile(join(tree, "a.txt"), "alpha");
      await writeFile(join(tree, "sub", "b.txt"), "beta");
      const f3 = fixture();
      await f3.lab.copyFromHost(tree, "b", "/home/lab/app");
      const execs3 = f3.runner.mock.calls.filter(
        ([args]) => args[0] === "exec",
      );
      expect(execs3).toHaveLength(3);
      expect(JSON.parse(execs3[0]![0].at(-1)!)).toMatchObject({
        argv: ["mkdir", "-p", "/home/lab/app", "/home/lab/app/sub"],
      });
      expect(JSON.parse(execs3[1]![0].at(-1)!)).toMatchObject({
        argv: ["node", "/opt/testlab/file.mjs", "write", "/home/lab/app/a.txt"],
      });
      expect(execs3[1]![1]?.stdin).toBe(
        Buffer.from("alpha").toString("base64"),
      );
      expect(JSON.parse(execs3[2]![0].at(-1)!)).toMatchObject({
        argv: [
          "node",
          "/opt/testlab/file.mjs",
          "write",
          "/home/lab/app/sub/b.txt",
        ],
      });
      expect(execs3[2]![1]?.stdin).toBe(Buffer.from("beta").toString("base64"));

      // Invalid destination paths.
      await expect(
        f3.lab.copyFromHost(single, "a", "/etc/passwd"),
      ).rejects.toThrow("Copy paths");
      await expect(
        f3.lab.copyFromHost(single, "a", "/home/lab/"),
      ).rejects.toThrow("Copy paths");

      // Symlink/junction as root or inside directory is rejected.
      const linkRoot = join(dir, "link-root");
      await symlink(tree, linkRoot, "junction");
      await expect(
        f3.lab.copyFromHost(linkRoot, "a", "/home/lab/out"),
      ).rejects.toThrow("symlink");
      await symlink(tree, join(tree, "inner-link"), "junction");
      await expect(
        f3.lab.copyFromHost(tree, "a", "/home/lab/out"),
      ).rejects.toThrow("symlink");
      await rm(join(tree, "inner-link"), { recursive: true, force: true });

      // Oversized file (> 8 MiB) is rejected.
      const big = join(dir, "big.bin");
      await writeFile(big, Buffer.alloc(8 * 1024 * 1024 + 1));
      await expect(
        f3.lab.copyFromHost(big, "a", "/home/lab/big.bin"),
      ).rejects.toThrow("8 MiB");

      // mkdir and write failures surface clearly.
      const fFail = fixture();
      fFail.result({ exitCode: 1, stdout: "", stderr: "disk full" });
      await expect(
        fFail.lab.copyFromHost(single, "a", "/home/lab/sub/hello.txt"),
      ).rejects.toThrow("Copy mkdir failed");
      await expect(
        fFail.lab.copyFromHost(single, "a", "/home/lab/hello.txt"),
      ).rejects.toThrow("Copy write failed");
      await expect(
        fFail.lab.copyFromHost(tree, "a", "/home/lab/app"),
      ).rejects.toThrow("Copy mkdir failed");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("rejects unsafe inputs and malformed infrastructure responses", async () => {
    const f = fixture();
    expect(() => new Testlab(null)).toThrow();
    expect(() => new Testlab({ ...state, version: 2 })).toThrow();
    expect(() => new Testlab({ ...state, extra: true })).toThrow();
    await expect(f.lab.exec("unknown", ["true"])).rejects.toThrow(
      "Unknown client",
    );
    await expect(f.lab.exec("a", [])).rejects.toThrow("exec requires");
    await expect(f.lab.exec("a", ["a\0b"])).rejects.toThrow("exec requires");
    await expect(
      f.lab.exec("a", ["true"], { cwd: "relative" }),
    ).rejects.toThrow("cwd");
    await expect(
      f.lab.exec("a", ["true"], { env: { "invalid-key": "x" } }),
    ).rejects.toThrow("environment");
    await expect(f.lab.exec("a", ["true"], { timeout: 0 })).rejects.toThrow(
      "Timeout",
    );
    f.runner.mockResolvedValueOnce(ok("someone-else"));
    await expect(f.lab.exec("a", ["true"])).rejects.toThrow("unowned");
    for (const response of [
      "null",
      "{}",
      JSON.stringify({ ...ok(), failure: "timeout" }),
    ]) {
      f.runner
        .mockResolvedValueOnce(ok(state.runId))
        .mockResolvedValueOnce(ok(response));
      await expect(f.lab.exec("a", ["true"])).rejects.toThrow();
    }
    f.runner
      .mockResolvedValueOnce(ok(state.runId))
      .mockResolvedValueOnce(ok(""));
    await expect(f.lab.address("a", "lan")).rejects.toThrow(
      "no network address",
    );
    f.runner.mockResolvedValueOnce({
      exitCode: 125,
      stdout: "",
      stderr: "daemon gone",
    });
    await expect(f.lab.exec("a", ["true"])).rejects.toThrow("daemon gone");
  });

  test("rolls back partially allocated resources and reports failed cleanup", async () => {
    const f = fixture();
    const original = f.runner.getMockImplementation()!;
    let created = 0;
    f.runner.mockImplementation(async (args, options) => {
      if (args[0] === "create" && ++created === 2)
        throw new Error("allocation failed");
      return original(args, options);
    });

    await expect(
      Testlab.up(state.topology, { runner: f.runner }),
    ).rejects.toThrow("allocation failed");
    expect(f.resources.container.size + f.resources.network.size).toBe(0);
    f.runner.mockImplementation(async (args) => {
      await Promise.resolve();
      if (args[0] === "image") return ok("1");
      throw new Error("Docker failed");
    });
    await expect(
      Testlab.up(state.topology, { runner: f.runner }),
    ).rejects.toThrow("startup and rollback failed");
    f.runner.mockResolvedValueOnce(ok("0"));
    await expect(
      Testlab.up(state.topology, { runner: f.runner }),
    ).rejects.toThrow("prepare");
  });

  test("requires successful CLI readiness and continues cleaning after one resource fails", async () => {
    const f = fixture();
    const original = f.runner.getMockImplementation()!;
    f.runner.mockImplementation((args, options) => {
      if (args[0] === "exec" && args.at(-1)?.includes("/workspace/apps/cli"))
        return Promise.resolve(
          ok(JSON.stringify({ exitCode: 1, stdout: "", stderr: "bad CLI" })),
        );
      return original(args, options);
    });
    await expect(
      Testlab.up(state.topology, { runner: f.runner }),
    ).rejects.toThrow("not ready");
    const cleanup = fixture();
    const cleanupRunner = cleanup.runner.getMockImplementation()!;
    cleanup.resources.container.add(`ipab-tl-${state.runId}-client-a`);
    cleanup.runner.mockImplementation((args, options) => {
      if (args[0] === "container" && args[1] === "rm")
        return Promise.resolve({ exitCode: 1, stdout: "", stderr: "busy" });
      return cleanupRunner(args, options);
    });
    await expect(cleanup.lab.down()).rejects.toThrow("Could not clean");
  });

  test("uses wider startup timeouts without raising default exec timeouts", async () => {
    const f = fixture();
    const started = await Testlab.up(state.topology, { runner: f.runner });
    const startCall = f.runner.mock.calls.find(([args]) => args[0] === "start");
    expect(startCall?.[1]?.timeout).toBe(120_000);
    f.runner.mockClear();
    await started.exec("a", ["true"]);
    const execCall = f.runner.mock.calls.find(([args]) => args[0] === "exec");
    expect(execCall?.[1]?.timeout).toBe(35_000);

    const custom = fixture();
    await Testlab.up(state.topology, {
      runner: custom.runner,
      startupTimeout: 45_000,
    });
    const customStart = custom.runner.mock.calls.find(
      ([args]) => args[0] === "start",
    );
    expect(customStart?.[1]?.timeout).toBe(45_000);
  });

  test("keeps the last health diagnostics when readiness times out and rolls back", async () => {
    const f = fixture();
    f.result({
      exitCode: 1,
      stdout: "",
      stderr: "Testlab health check failed: certificate has expired",
    });
    await expect(
      Testlab.up(state.topology, { runner: f.runner, timeout: 5 }),
    ).rejects.toThrow(
      "Last health diagnostics: Testlab health check failed: certificate has expired",
    );
    expect(f.resources.container.size + f.resources.network.size).toBe(0);
  });

  test("never deletes unexpected or foreign labelled resources", async () => {
    const f = fixture();
    f.runner.mockImplementation((args) =>
      Promise.resolve(args[1] === "ls" ? ok("foreign-name") : ok("other")),
    );
    await expect(f.lab.down()).rejects.toThrow("Could not clean");
    expect(f.runner.mock.calls.some(([args]) => args[1] === "rm")).toBe(false);
    expect(f.runner.mock.calls[0]![0]).toContain(
      `label=${OWNER_LABEL}=${state.runId}`,
    );
    expect(IMAGE_LABEL).toBe("io.ipab.testlab.image");
  });

  test("polls conditions rather than sleeping and bounds readiness", async () => {
    let attempts = 0;
    await waitFor(() => Promise.resolve(++attempts === 3), {
      timeout: 100,
      interval: 1,
    });
    expect(attempts).toBe(3);
    await expect(
      waitFor(() => Promise.resolve(false), { timeout: 1, interval: 1 }),
    ).rejects.toThrow("timed out");
    await expect(
      waitFor(() => new Promise<boolean>(() => {}), { timeout: 1 }),
    ).rejects.toThrow("timed out");
    expect(timeoutMs()).toBe(30_000);
    expect(() => timeoutMs(Infinity)).toThrow();
  });
});
