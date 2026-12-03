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
import { loadCase, parseCopyUri, type TestCase } from "../src/case.js";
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
    const withRetry = value();
    withRetry.steps = [
      { ...withRetry.steps[0]!, retry: { timeout: 5000 } },
      {
        ...withRetry.steps[0]!,
        id: "second",
        retry: { timeout: 10_000, interval: 250 },
      },
    ];
    await bundle(withRetry);
    expect((await loadCase(dir)).testcase).toEqual(withRetry);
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
              from: "client://a/home/lab/a",
              to: "client://c/home/lab/b",
            },
          },
        ],
      }),
    ],
    [
      "undeclared copy source client",
      (v: TestCase) => ({
        ...v,
        steps: [
          {
            id: "copy",
            expected: "intent",
            assert: ["matches"],
            copy: {
              from: "client://missing/home/lab/a",
              to: "client://b/home/lab/b",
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
              from: "client://a/home/lab/../a",
              to: "client://b/home/lab/b",
            },
          },
        ],
      }),
    ],
    [
      "bundle copy destination",
      (v: TestCase) => ({
        ...v,
        steps: [
          {
            id: "copy",
            expected: "intent",
            assert: ["matches"],
            copy: {
              from: "client://a/home/lab/a",
              to: "bundle:///out.txt",
            },
          },
        ],
      }),
    ],
    [
      "bundle copy traversal",
      (v: TestCase) => ({
        ...v,
        steps: [
          {
            id: "copy",
            expected: "intent",
            assert: ["matches"],
            copy: {
              from: "bundle:///../outside.txt",
              to: "client://b/home/lab/b",
            },
          },
        ],
      }),
    ],
    [
      "bundle copy unsupported scheme",
      (v: TestCase) => ({
        ...v,
        steps: [
          {
            id: "copy",
            expected: "intent",
            assert: ["matches"],
            copy: {
              from: "http://example.com/a",
              to: "client://b/home/lab/b",
            },
          },
        ],
      }),
    ],
    [
      "retry missing timeout",
      (v: TestCase) => ({
        ...v,
        steps: [{ ...v.steps[0], retry: { interval: 200 } }],
      }),
    ],
    [
      "retry negative interval",
      (v: TestCase) => ({
        ...v,
        steps: [{ ...v.steps[0], retry: { timeout: 1000, interval: -1 } }],
      }),
    ],
    [
      "retry unknown field",
      (v: TestCase) => ({
        ...v,
        steps: [{ ...v.steps[0], retry: { timeout: 1000, extra: true } }],
      }),
    ],
    [
      "retry on copy step",
      (v: TestCase) => ({
        ...v,
        steps: [
          {
            id: "copy",
            expected: "intent",
            assert: ["matches"],
            retry: { timeout: 1000 },
            copy: {
              from: "client://a/home/lab/a",
              to: "client://b/home/lab/b",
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
  test("parses copy URIs and validates bundle copy sources at load time", async () => {
    expect(parseCopyUri("bundle:///fixtures/app")).toEqual({
      kind: "bundle",
      path: "fixtures/app",
    });
    expect(parseCopyUri("client://owner/home/lab/app")).toEqual({
      kind: "client",
      client: "owner",
      path: "/home/lab/app",
    });
    for (const invalid of [
      "bundle:///",
      "bundle:////abs",
      "bundle:///a\\b",
      "bundle:///a:b",
      "bundle:///a\0b",
      "bundle:///a/../b",
      "client://a",
      "client://BAD/home/lab/a",
      "client://a/etc/passwd",
      "client://a/home/lab/",
      "client://a/home/lab/../a",
      "client://a/home/lab/a:b",
      "file:///home/lab/a",
    ])
      expect(() => parseCopyUri(invalid)).toThrow();

    await mkdir(join(dir, "fixtures", "app"), { recursive: true });
    await writeFile(join(dir, "fixtures", "note.txt"), "hello");
    await writeFile(join(dir, "fixtures", "app", "index.txt"), "world");
    const v = value();
    v.steps.push(
      {
        id: "seed-file",
        copy: {
          from: "bundle:///fixtures/note.txt",
          to: "client://a/home/lab/note.txt",
        },
        expected: "Copy single bundle file",
        assert: ["matches"],
      },
      {
        id: "seed-dir",
        copy: {
          from: "bundle:///fixtures/app",
          to: "client://b/home/lab/app",
        },
        expected: "Copy bundle directory",
        assert: ["matches"],
      },
    );
    await bundle(v);
    expect((await loadCase(dir)).testcase).toEqual(v);

    // Missing bundle source fails at load time.
    const missing = value();
    missing.steps.push({
      id: "missing",
      copy: {
        from: "bundle:///fixtures/nope.txt",
        to: "client://a/home/lab/nope.txt",
      },
      expected: "Missing source",
      assert: ["matches"],
    });
    await bundle(missing);
    await expect(loadCase(dir)).rejects.toThrow();

    // Symlink/junction escaping bundle directory fails at load time.
    await symlink(
      resolve("examples/shell-case"),
      join(dir, "fixtures", "escape"),
      "junction",
    );
    const escaped = value();
    escaped.steps.push({
      id: "escaped",
      copy: {
        from: "bundle:///fixtures/escape",
        to: "client://a/home/lab/escape",
      },
      expected: "Escaped source",
      assert: ["matches"],
    });
    await bundle(escaped);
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
    const copyFromHost = vi.spyOn(lab, "copyFromHost").mockResolvedValue();
    const down = vi.spyOn(lab, "down").mockResolvedValue();
    const up = vi
      .spyOn(Testlab, "up")
      .mockImplementation(async (_topology, options) => {
        await options?.onCreate?.(state);
        return lab;
      });
    return { lab, shell, run, close, copy, copyFromHost, down, up };
  }
  test("requires explicit trust before filesystem, import or allocation", async () => {
    const f = lab();
    await expect(runCase("does-not-exist")).rejects.toThrow("--trust");
    expect(f.up).not.toHaveBeenCalled();
    expect(assertionWorker).not.toHaveBeenCalled();
  });
  test("runs ordered steps, reuses sessions, transfers files and protects reports", async () => {
    await mkdir(join(dir, "fixtures", "app"), { recursive: true });
    await writeFile(join(dir, "fixtures", "app", "a.txt"), "data");
    const v = value();
    v.steps.push(
      { ...v.steps[0]!, id: "again" },
      {
        id: "seed",
        expected: "seed fixture",
        assert: ["matches"],
        copy: {
          from: "bundle:///fixtures/app",
          to: "client://a/home/lab/app",
        },
      },
      {
        id: "copy",
        expected: "handoff",
        assert: ["matches"],
        copy: {
          from: "client://a/home/lab/request",
          to: "client://b/home/lab/request",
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
    expect(f.copyFromHost).toHaveBeenCalledWith(
      expect.stringMatching(/fixtures[\\/]app$/),
      "a",
      "/home/lab/app",
    );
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
  test("passes completed prior steps in assertion context", async () => {
    const v = value();
    v.steps.push(
      {
        id: "copy",
        expected: "handoff",
        assert: ["matches"],
        copy: {
          from: "client://a/home/lab/a",
          to: "client://b/home/lab/b",
        },
      },
      { ...v.steps[0]!, id: "second", client: "b", run: "echo two" },
    );
    await bundle(v);
    const f = lab();
    f.run
      .mockResolvedValueOnce({ exitCode: 0, stdout: "one", stderr: "" })
      .mockResolvedValueOnce({ exitCode: 0, stdout: "two", stderr: "" });
    const seen: Record<string, unknown>[] = [];
    vi.mocked(assertionWorker).mockImplementation((...args) => {
      if (args[5]) seen.push(structuredClone(args[6] ?? {}));
      return Promise.resolve(undefined);
    });
    const report = await runCase(dir, { trust: true });
    expect(report.status).toBe("passed");
    expect(seen).toEqual([
      {},
      { first: { exitCode: 0, stdout: "one", stderr: "" } },
      {
        first: { exitCode: 0, stdout: "one", stderr: "" },
        copy: { exitCode: 0, stdout: "", stderr: "" },
      },
    ]);
  });
  test("retries a run step until assertions pass and preserves last attempt on expiry", async () => {
    const v = value();
    v.steps = [
      {
        id: "poll",
        client: "a",
        run: "check",
        retry: { timeout: 2000, interval: 50 },
        expected: "Eventual consistency",
        assert: ["matches"],
      },
      {
        id: "after",
        client: "a",
        run: "done",
        expected: "Uses passed retry output",
        assert: ["matches"],
      },
    ];
    await bundle(v);
    const f = lab();
    f.run
      .mockResolvedValueOnce({ exitCode: 0, stdout: "pending", stderr: "" })
      .mockRejectedValueOnce(new Error("transient error"))
      .mockResolvedValueOnce({ exitCode: 0, stdout: "ready", stderr: "" })
      .mockResolvedValueOnce({ exitCode: 0, stdout: "final", stderr: "" });
    const seen: Record<string, unknown>[] = [];
    vi.mocked(assertionWorker)
      .mockResolvedValueOnce(undefined) // preflight
      .mockResolvedValueOnce("not ready yet") // poll attempt 1
      .mockImplementationOnce((...args) => {
        seen.push(structuredClone(args[6] ?? {}));
        return Promise.resolve(undefined);
      }) // poll attempt 3
      .mockImplementationOnce((...args) => {
        seen.push(structuredClone(args[6] ?? {}));
        return Promise.resolve(undefined);
      }); // after
    const passed = await runCase(dir, { trust: true });
    expect(passed.status).toBe("passed");
    expect(passed.steps[0]).toMatchObject({
      status: "passed",
      actual: { exitCode: 0, stdout: "ready", stderr: "" },
      assertions: [{ name: "matches", status: "passed" }],
    });
    expect(passed.steps[0]?.error).toBeUndefined();
    expect(seen).toEqual([
      {},
      { poll: { exitCode: 0, stdout: "ready", stderr: "" } },
    ]);

    // Expiry retains the last attempt's actual and assertions.
    v.steps = [
      {
        id: "expire",
        client: "a",
        run: "check",
        retry: { timeout: 80, interval: 50 },
        expected: "Times out",
        assert: ["matches"],
      },
    ];
    await bundle(v);
    let attempt = 0;
    f.run.mockReset().mockImplementation(() => {
      attempt += 1;
      return Promise.resolve({
        exitCode: 0,
        stdout: `attempt-${attempt}`,
        stderr: "",
      });
    });
    vi.mocked(assertionWorker)
      .mockReset()
      .mockResolvedValueOnce(undefined)
      .mockImplementation(() => Promise.resolve(`still-failing-${attempt}`));
    const expired = await runCase(dir, { trust: true });
    expect(expired.status).toBe("failed");
    expect(attempt).toBeGreaterThanOrEqual(2);
    expect(expired.steps[0]).toMatchObject({
      status: "failed",
      actual: { exitCode: 0, stdout: `attempt-${attempt}`, stderr: "" },
      assertions: [
        {
          name: "matches",
          status: "failed",
          error: `still-failing-${attempt}`,
        },
      ],
    });

    // Aborting during retry sleep stops retrying immediately.
    v.steps = [
      {
        id: "abort-retry",
        client: "a",
        run: "check",
        retry: { timeout: 5000, interval: 5000 },
        expected: "Aborted during sleep",
        assert: ["matches"],
      },
    ];
    await bundle(v);
    const controller = new AbortController();
    f.run.mockReset().mockResolvedValue({
      exitCode: 0,
      stdout: "first",
      stderr: "",
    });
    vi.mocked(assertionWorker)
      .mockReset()
      .mockResolvedValueOnce(undefined)
      .mockImplementationOnce(() => {
        setTimeout(() => {
          controller.abort(new Error("stop retry"));
        }, 20);
        return Promise.resolve("not yet");
      });
    const aborted = await runCase(dir, {
      trust: true,
      signal: controller.signal,
    });
    expect(aborted.status).toBe("failed");
    expect(aborted.steps[0]?.error).toBe("stop retry");
    expect(f.run).toHaveBeenCalledTimes(1);
  });
});
