import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { stringify } from "yaml";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { loadCase, type TestCase } from "../src/case.js";
import { testcaseType } from "../src/case-schema.js";
import { Testlab, type LabState } from "../src/lab.js";
import { runCase } from "../src/run-case.js";
import { assertionWorker } from "../src/assertions.js";
import type { ShellSession } from "../src/shell.js";
import { runCli } from "../src/cli.js";

vi.mock("../src/assertions.js", () => ({ assertionWorker: vi.fn() }));
let dir: string;
const value = (): TestCase => ({
  version: 1,
  title: "Test",
  topology: { clients: ["a", "b"], networks: {} },
  assertions: "assertions.mjs",
  steps: [
    {
      id: "first",
      client: "a",
      run: "x=one",
      expected: "Natural language intent",
      assert: ["matches"],
    },
  ],
});
async function bundle(
  testcase: unknown = value(),
  type: unknown = testcaseType,
) {
  await writeFile(
    join(dir, ".bundle.yaml"),
    "title: Test\nentry: testcase.yaml\ntype: .bundle-type.yaml\n",
  );
  await writeFile(join(dir, ".bundle-type.yaml"), stringify(type));
  await writeFile(join(dir, "testcase.yaml"), stringify(testcase));
  await writeFile(join(dir, "assertions.mjs"), "export function matches() {}");
}
beforeEach(async () => {
  await mkdir(".test-work", { recursive: true });
  dir = await mkdtemp(resolve(".test-work", "case-"));
  vi.mocked(assertionWorker).mockResolvedValue(undefined);
});
afterEach(async () => {
  vi.restoreAllMocks();
  vi.mocked(assertionWorker).mockReset();
  await rm(dir, { recursive: true, force: true });
});

describe("strict local Content Bundle loading", { tags: ["unit"] }, () => {
  test("loads the documented type and preserves multiline shell text", async () => {
    await bundle();
    expect((await loadCase(dir)).testcase).toEqual(value());
    expect((await loadCase("examples/shell-case")).testcase.steps).toHaveLength(
      6,
    );
  });
  test.each([
    ["unknown field", (v: TestCase) => ({ ...v, surprise: true })],
    ["invalid version", (v: TestCase) => ({ ...v, version: 2 })],
    ["invalid bound", (v: TestCase) => ({ ...v, timeout: Infinity })],
    ["empty steps", (v: TestCase) => ({ ...v, steps: [] })],
    [
      "bad export",
      (v: TestCase) => ({
        ...v,
        steps: [{ ...v.steps[0], assert: ["not-valid!"] }],
      }),
    ],
    [
      "unknown client",
      (v: TestCase) => ({
        ...v,
        steps: [{ ...v.steps[0], client: "missing" }],
      }),
    ],
    [
      "duplicate IDs",
      (v: TestCase) => ({ ...v, steps: [v.steps[0], v.steps[0]] }),
    ],
    [
      "NUL script",
      (v: TestCase) => ({ ...v, steps: [{ ...v.steps[0], run: "a\0b" }] }),
    ],
    [
      "module extension",
      (v: TestCase) => ({ ...v, assertions: "assertions.js" }),
    ],
    [
      "module escape",
      (v: TestCase) => ({ ...v, assertions: "../assertions.mjs" }),
    ],
    [
      "network role",
      (v: TestCase) => ({ ...v, topology: { ...v.topology, pivot: "a" } }),
    ],
    [
      "unknown network member",
      (v: TestCase) => ({
        ...v,
        topology: { ...v.topology, networks: { lan: { clients: ["c"] } } },
      }),
    ],
    [
      "bad copy client",
      (v: TestCase) => ({
        ...v,
        steps: [
          {
            id: "copy",
            expected: "intent",
            assert: ["matches"],
            copy: {
              fromClient: "a",
              toClient: "c",
              source: "/home/lab/a",
              destination: "/home/lab/b",
            },
          },
        ],
      }),
    ],
    [
      "bad copy path",
      (v: TestCase) => ({
        ...v,
        steps: [
          {
            id: "copy",
            expected: "intent",
            assert: ["matches"],
            copy: {
              fromClient: "a",
              toClient: "b",
              source: "/home/lab/../a",
              destination: "/home/lab/b",
            },
          },
        ],
      }),
    ],
  ])("rejects %s before execution", async (_label, change) => {
    await bundle(change(value()));
    await expect(loadCase(dir)).rejects.toThrow();
  });
  test("rejects duplicate YAML keys, inaccurate schema and wrong manifest type", async () => {
    await bundle();
    await writeFile(join(dir, "testcase.yaml"), "version: 1\nversion: 1");
    await expect(loadCase(dir)).rejects.toThrow();
    await bundle(value(), { contentType: "application/yaml", schema: true });
    await expect(loadCase(dir)).rejects.toThrow("Unsupported");
    await writeFile(
      join(dir, ".bundle.yaml"),
      "title: Test\nentry: testcase.yaml\ntype: type.yaml",
    );
    await expect(loadCase(dir)).rejects.toThrow(".bundle-type.yaml");
  });
  test("rejects non-directory sources, oversized files and symlink escape", async () => {
    await bundle();
    await expect(loadCase(join(dir, "testcase.yaml"))).rejects.toThrow(
      "directory",
    );
    await writeFile(join(dir, "testcase.yaml"), "a".repeat(1024 * 1024 + 1));
    await expect(loadCase(dir)).rejects.toThrow("1 MiB");
    await rm(join(dir, "testcase.yaml"));
    // Directory junctions are available without Windows symlink privilege.
    await symlink(
      resolve("examples/shell-case"),
      join(dir, "outside"),
      "junction",
    );
    await writeFile(
      join(dir, ".bundle.yaml"),
      "title: Test\nentry: outside/testcase.yaml\ntype: .bundle-type.yaml",
    );
    await expect(loadCase(dir)).rejects.toThrow("escapes");
  });
});

describe("case execution orchestration", { tags: ["mock"] }, () => {
  const state: LabState = {
    version: 1,
    runId: "c".repeat(32),
    image: "ipab-testlab:local",
    topology: value().topology,
  };
  function lab() {
    const lab = new Testlab(state);
    const run = vi
      .fn()
      .mockResolvedValue({ exitCode: 0, stdout: "one", stderr: "" });
    const close = vi.fn().mockResolvedValue(undefined);
    const session = { run, close } as unknown as ShellSession;
    const shell = vi.spyOn(lab, "shell").mockResolvedValue(session);
    const copy = vi.spyOn(lab, "copy").mockResolvedValue();
    const down = vi.spyOn(lab, "down").mockResolvedValue();
    const up = vi
      .spyOn(Testlab, "up")
      .mockImplementation(async (_topology, options) => {
        await options?.onCreate?.(state);
        return lab;
      });
    return { lab, shell, run, close, copy, down, up };
  }
  test("requires explicit trust before filesystem, import or allocation", async () => {
    const f = lab();
    await expect(runCase("does-not-exist")).rejects.toThrow("--trust");
    expect(f.up).not.toHaveBeenCalled();
    expect(assertionWorker).not.toHaveBeenCalled();
  });
  test("runs ordered steps, reuses sessions, transfers files and protects reports", async () => {
    const v = value();
    v.steps.push(
      { ...v.steps[0]!, id: "again" },
      {
        id: "copy",
        expected: "handoff",
        assert: ["matches"],
        copy: {
          fromClient: "a",
          source: "/home/lab/request",
          toClient: "b",
          destination: "/home/lab/request",
        },
      },
    );
    await bundle(v);
    const f = lab();
    const path = join(dir, "report.json");
    const report = await runCase(dir, {
      trust: true,
      image: "custom:local",
      startupTimeout: 45_000,
      report: path,
    });
    expect(report.status).toBe("passed");
    expect(f.up).toHaveBeenCalledWith(
      v.topology,
      expect.objectContaining({
        image: "custom:local",
        startupTimeout: 45_000,
      }),
    );
    expect(f.shell).toHaveBeenCalledTimes(1);
    expect(f.copy).toHaveBeenCalledWith(
      "a",
      "/home/lab/request",
      "b",
      "/home/lab/request",
    );
    expect(f.close).toHaveBeenCalled();
    expect(f.down).toHaveBeenCalled();
    expect(JSON.parse(await readFile(path, "utf8"))).toEqual(report);
    expect((await runCase(dir, { trust: true, report: path })).error).toContain(
      "EEXIST",
    );
  });
  test("records failed code separately from natural language and stops", async () => {
    const v = value();
    v.steps.push({ ...v.steps[0]!, id: "never" });
    await bundle(v);
    const f = lab();
    vi.mocked(assertionWorker)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce("Expected one, got two");
    const report = await runCase(dir, { trust: true });
    expect(report.status).toBe("failed");
    expect(report.steps).toHaveLength(1);
    expect(report.steps[0]).toMatchObject({
      expected: "Natural language intent",
      command: "x=one",
      client: "a",
      actual: { exitCode: 0, stdout: "one", stderr: "" },
      assertions: [
        { name: "matches", status: "failed", error: "Expected one, got two" },
      ],
    });
    expect(f.down).toHaveBeenCalled();
  });
  test("captures session loss partial output and cleanup failure", async () => {
    await bundle();
    const f = lab();
    f.run.mockRejectedValue(
      new Error("session lost", {
        cause: { exitCode: -1, stdout: "partial", stderr: "diagnostic" },
      }),
    );
    f.down.mockRejectedValue(new Error("retry down"));
    const report = await runCase(dir, { trust: true });
    expect(report.steps[0]).toMatchObject({
      error: "session lost",
      actual: { stdout: "partial" },
    });
    expect(report.cleanup).toEqual({ status: "failed", error: "retry down" });
  });
  test("retries scoped startup rollback from its receipt and always downs after session-close errors", async () => {
    await bundle();
    const f = lab();
    const down = vi.spyOn(Testlab.prototype, "down").mockResolvedValue();
    f.up.mockImplementationOnce(async (_topology, options) => {
      await options?.onCreate?.(state);
      throw new Error("startup failed");
    });
    const startup = await runCase(dir, { trust: true });
    expect(startup.error).toBe("startup failed");
    expect(startup.cleanup.status).toBe("passed");
    expect(down).toHaveBeenCalledOnce();
    f.close.mockRejectedValue(new Error("session close failed"));
    const closed = await runCase(dir, { trust: true });
    expect(closed.cleanup).toMatchObject({
      status: "failed",
      error: "session close failed",
    });
    expect(f.down).toHaveBeenCalledOnce();
  });
  test("records ordinary exceptions, invalid export and cancelled preflight without allocating", async () => {
    await bundle();
    const f = lab();
    vi.mocked(assertionWorker).mockResolvedValueOnce("missing export");
    expect((await runCase(dir, { trust: true })).error).toContain(
      "missing export",
    );
    expect(f.up).not.toHaveBeenCalled();
    const controller = new AbortController();
    controller.abort(new Error("cancelled"));
    expect(
      (await runCase(dir, { trust: true, signal: controller.signal })).error,
    ).toContain("cancelled");
    f.run.mockRejectedValue("plain failure");
    expect((await runCase(dir, { trust: true })).steps[0]?.error).toBe(
      "plain failure",
    );
  });
  test("CLI returns versioned failed reports and validates new flags", async () => {
    await bundle();
    const f = lab();
    const out: string[] = [],
      err: string[] = [];
    const io = {
      out: (s: string) => out.push(s),
      err: (s: string) => err.push(s),
    };
    expect(await runCli(["run", dir, "--json"], io)).toBe(1);
    expect(err.join("")).toContain("--trust");
    vi.mocked(assertionWorker)
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce("mismatch");
    expect(await runCli(["run", dir, "--trust", "--json"], io)).toBe(1);
    expect(JSON.parse(out.at(-1)!)).toMatchObject({
      version: 1,
      status: "failed",
    });
    expect(
      await runCli(["run", dir, "--trust", "--startup-timeout", "45000"], io),
    ).toBe(0);
    expect(f.up).toHaveBeenLastCalledWith(
      value().topology,
      expect.objectContaining({ startupTimeout: 45_000 }),
    );
    expect(out.at(-1)).toContain("passed");
    for (const argv of [
      ["down", "--trust"],
      ["run", dir, "--state", "x"],
    ])
      expect(await runCli(argv, io)).toBe(1);
  });
});
