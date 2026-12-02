import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test, vi } from "vitest";
import type { CliIO } from "../src/cli.js";

const runCli = vi.hoisted(() =>
  vi.fn<(args: string[], io: CliIO) => Promise<number>>(),
);
vi.mock("../src/cli.js", () => ({ runCli }));
const stdin = Object.getOwnPropertyDescriptor(process, "stdin")!;
const exitCode = process.exitCode;

afterEach(() => {
  Object.defineProperty(process, "stdin", stdin);
  process.exitCode = exitCode;
  vi.restoreAllMocks();
  vi.resetModules();
  runCli.mockReset();
});

describe("executable stream boundary", { tags: ["mock"] }, () => {
  test.each([false, true])(
    "preserves separate streams and handles TTY=%s input",
    async (isTTY) => {
      const input = Object.assign(new PassThrough(), { isTTY });
      Object.defineProperty(process, "stdin", {
        configurable: true,
        value: input,
      });
      const stdout = vi.spyOn(process.stdout, "write").mockReturnValue(true);
      const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
      runCli.mockImplementation(async (_args, io) => {
        io.out("primary");
        io.err("diagnostic");
        expect(await io.input?.()).toBe(isTTY ? "" : "输入\n");
        return 17;
      });
      input.end("输入\n");
      await import("../src/bin.js");
      expect(stdout).toHaveBeenCalledWith("primary");
      expect(stderr).toHaveBeenCalledWith("diagnostic");
      expect(process.exitCode).toBe(17);
    },
  );

  test("rejects oversized piped input instead of accumulating without a bound", async () => {
    const input = Object.assign(new PassThrough(), { isTTY: false });
    Object.defineProperty(process, "stdin", {
      configurable: true,
      value: input,
    });
    runCli.mockImplementation(async (_args, io) => {
      await expect(io.input?.()).rejects.toThrow("stdin exceeded 16 MiB");
      return 1;
    });
    input.end(Buffer.alloc(17 * 1024 * 1024));
    await import("../src/bin.js");
  });
});
