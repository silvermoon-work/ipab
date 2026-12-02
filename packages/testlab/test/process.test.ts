import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, test, vi } from "vitest";

const spawn = vi.hoisted(() => vi.fn());
vi.mock("node:child_process", () => ({ spawn }));
import { docker } from "../src/process.js";

function child() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
  });
}
afterEach(() => {
  vi.useRealTimers();
  spawn.mockReset();
});

describe("bounded Docker subprocess adapter", { tags: ["mock"] }, () => {
  test("retains output and nonzero exits with no shell", async () => {
    const proc = child();
    spawn.mockReturnValue(proc);
    const diagnostic = vi.fn();
    const result = docker(["exec", "opaque;arg"], {
      stdin: "hello",
      env: { EXAMPLE: "true" },
      timeout: 1000,
      diagnostic,
    });
    proc.stdout.write("out");
    proc.stderr.write("err");
    proc.emit("close", 7);
    expect(await result).toEqual({ exitCode: 7, stdout: "out", stderr: "err" });
    expect(diagnostic).toHaveBeenCalledWith("out");
    expect(spawn).toHaveBeenCalledWith(
      "docker",
      ["exec", "opaque;arg"],
      expect.objectContaining({
        shell: false,
        windowsHide: true,
        env: { EXAMPLE: "true" },
      }),
    );
  });

  test.each(["error", "signal", "stdin", "limit", "timeout"])(
    "throws infrastructure failures: %s",
    async (mode) => {
      vi.useFakeTimers();
      const proc = child();
      spawn.mockReturnValue(proc);
      const result = docker(["info"], { timeout: 10 });
      const check = expect(result).rejects.toThrow();
      if (mode === "error") proc.emit("error", new Error("Docker missing"));
      if (mode === "stdin") proc.stdin.emit("error", new Error("input failed"));
      if (mode === "limit") proc.stdout.write(Buffer.alloc(33 * 1024 * 1024));
      if (mode === "timeout") await vi.advanceTimersByTimeAsync(11);
      proc.emit("close", mode === "signal" ? null : 1);
      await check;
      if (["stdin", "limit", "timeout"].includes(mode))
        expect(proc.kill).toHaveBeenCalled();
    },
  );

  test("tolerates child closing stdin early", async () => {
    const proc = child();
    spawn.mockReturnValue(proc);
    const result = docker(["info"]);
    proc.stdin.emit(
      "error",
      Object.assign(new Error("pipe"), { code: "EPIPE" }),
    );
    proc.emit("close", 0);
    expect((await result).exitCode).toBe(0);
    await expect(docker([], { timeout: -1 })).rejects.toThrow("Timeout");
  });
});
