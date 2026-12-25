import { readFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";

const { runCli, loadCli } = vi.hoisted(() => ({
  runCli: vi.fn().mockResolvedValue(2),
  loadCli: vi.fn(),
}));
vi.mock("../src/cli.js", () => {
  loadCli();
  return { runCli };
});
vi.mock("node:fs/promises", { spy: true });

async function entrypoint(args: string[]) {
  vi.resetModules();
  vi.stubGlobal(
    "process",
    Object.create(process, {
      argv: { value: [process.execPath, "ipab", ...args] },
      exitCode: { value: undefined, writable: true },
    }),
  );
  const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
  try {
    await import("../src/main.js");
    return {
      code: process.exitCode,
      output: stdout.mock.calls.map(([chunk]) => chunk),
    };
  } finally {
    stdout.mockRestore();
    vi.unstubAllGlobals();
  }
}

describe("CLI entrypoint", { tags: ["mock"] }, () => {
  afterEach(() => {
    runCli.mockClear();
    loadCli.mockClear();
    vi.mocked(readFile).mockRestore();
  });

  it("uses the metadata fast path for standalone --version without loading the CLI", async () => {
    vi.mocked(readFile).mockResolvedValue('{"version":"1.2.3-rc.2"}');
    expect(await entrypoint(["--version"])).toEqual({
      code: 0,
      output: ["1.2.3-rc.2\n"],
    });
    expect(loadCli).not.toHaveBeenCalled();
  });

  it.each(["null", "[]", "false", '{"version":0}', '{"version":"  "}', "{"])(
    "delegates invalid package metadata (%s) to normal CLI handling",
    async (metadata) => {
      vi.mocked(readFile).mockResolvedValue(metadata);
      expect(await entrypoint(["--version"])).toEqual({ code: 2, output: [] });
      expect(runCli).toHaveBeenCalledExactlyOnceWith(["--version"]);
    },
  );

  it("uses normal CLI handling for version combined with another argument", async () => {
    const argv = ["--version", "--json"];
    expect(await entrypoint(argv)).toEqual({ code: 2, output: [] });
    expect(readFile).not.toHaveBeenCalled();
    expect(runCli).toHaveBeenCalledExactlyOnceWith(argv);
  });
});
