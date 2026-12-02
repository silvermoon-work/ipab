import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { spawn } from "node:child_process";
import { outputLimit, ShellSession } from "../src/shell.js";

vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
function child() {
  return Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    kill: vi.fn(),
    exitCode: null as number | null,
    signalCode: null,
  });
}
let process: ReturnType<typeof child>;
function reset() {
  process = child();
  vi.mocked(spawn).mockReturnValue(
    process as unknown as ReturnType<typeof spawn>,
  );
}
beforeEach(reset);
afterEach(() => vi.useRealTimers());
const ready = () => process.stdout.write('{"ready":true}\n');
const response = (value: object) =>
  process.stdout.write(`${JSON.stringify(value)}\n`);
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

describe("persistent Docker stream boundary", { tags: ["mock"] }, () => {
  test.each(["none", "complete", "prefix"])(
    "retains streamed partial output on Docker loss (%s marker)",
    async (kind) => {
      const shell = new ShellSession("container");
      ready();
      const pending = shell.run("printf partial");
      await tick();
      const request = JSON.parse(String(process.stdin.read())) as {
        token: string;
      };
      const marker =
        kind === "complete"
          ? `\0${request.token}:0\0`
          : kind === "prefix"
            ? `\0${request.token.slice(0, 5)}`
            : "";
      response({
        stream: "stdout",
        data: Buffer.from(`你好${marker}`).toString("base64"),
      });
      response({
        stream: "stderr",
        data: Buffer.from("detail").toString("base64"),
      });
      process.emit("close", 1);
      await expect(pending).rejects.toMatchObject({
        cause: { stdout: "你好", stderr: "detail" },
      });
    },
  );
  test("preserves exact outputs, rejects concurrent use and closes once", async () => {
    const shell = new ShellSession("safe-container");
    ready();
    const result = shell.run("x='你好'");
    await tick();
    await expect(shell.run("pwd")).rejects.toThrow("already");
    response({ exitCode: 7, stdout: "你好", stderr: "no-newline" });
    expect(await result).toEqual({
      exitCode: 7,
      stdout: "你好",
      stderr: "no-newline",
    });
    expect(spawn).toHaveBeenCalledWith(
      "docker",
      expect.arrayContaining(["exec", "-i", "safe-container"]),
      expect.objectContaining({ shell: false }),
    );
    const close = shell.close();
    expect(shell.close()).toBe(close);
    process.emit("close", 0);
    await close;
    await expect(shell.run("pwd")).rejects.toThrow("lost");
  });
  test("returns partial output with supervisor errors and never restarts", async () => {
    const shell = new ShellSession("container");
    ready();
    const result = shell.run("exit");
    await tick();
    response({
      failure: "shell exited",
      exitCode: -1,
      stdout: "partial",
      stderr: "",
    });
    await expect(result).rejects.toMatchObject({
      message: "shell exited",
      cause: { stdout: "partial" },
    });
    await expect(shell.run("echo no")).rejects.toThrow("shell exited");
    process.exitCode = 0;
    await shell.close();
  });
  test("reports Docker disappearance and invalid protocol", async () => {
    const shell = new ShellSession("container");
    ready();
    const result = shell.run("sleep 100");
    await tick();
    process.stderr.write("stopped");
    process.emit("close", 1);
    await expect(result).rejects.toThrow("stopped");
    reset();
    const other = new ShellSession("container");
    ready();
    const invalid = other.run("echo");
    await tick();
    process.stdout.write("not JSON\n");
    await expect(invalid).rejects.toThrow("framing");
    process.emit("close", 1);
  });
  test("handles stdin errors and readiness spawn failure", async () => {
    const shell = new ShellSession("container");
    const result = shell.run("echo");
    process.emit("error", new Error("ENOENT docker"));
    await expect(result).rejects.toThrow("ENOENT");
    process.emit("close", 1);
    reset();
    const other = new ShellSession("container");
    ready();
    const pending = other.run("echo");
    await tick();
    process.stdin.emit("error", new Error("EPIPE"));
    await expect(pending).rejects.toThrow("EPIPE");
    process.emit("close", 1);
  });
  test("cancels via supervisor and preserves its partial result", async () => {
    const shell = new ShellSession("container");
    ready();
    const controller = new AbortController();
    const result = shell.run("sleep 100", { signal: controller.signal });
    await tick();
    controller.abort();
    response({
      failure: "closed",
      exitCode: -1,
      stdout: "partial",
      stderr: "",
    });
    await expect(result).rejects.toThrow("closed");
    process.emit("close", 1);
  });
  test("bounds readiness, supervisor response and close", async () => {
    vi.useFakeTimers();
    const shell = new ShellSession("container");
    const result = expect(shell.run("echo")).rejects.toThrow("readiness");
    await vi.advanceTimersByTimeAsync(10_000);
    await result;
    process.emit("close", 1);
    reset();
    const other = new ShellSession("container");
    ready();
    const hung = expect(other.run("sleep", { timeout: 1 })).rejects.toThrow(
      "supervisor",
    );
    await vi.advanceTimersByTimeAsync(5001);
    await hung;
    const closed = other.close();
    await vi.advanceTimersByTimeAsync(2000);
    expect(process.kill).toHaveBeenCalled();
    process.emit("close", 1);
    await closed;
  });
  test("validates limits and scripts without running Docker commands", async () => {
    expect(outputLimit()).toBe(1024 * 1024);
    for (const n of [0, Infinity, 16_777_217])
      expect(() => outputLimit(n)).toThrow();
    const shell = new ShellSession("container");
    ready();
    await expect(shell.run("\0")).rejects.toThrow("NUL");
    const controller = new AbortController();
    controller.abort();
    await expect(
      shell.run("pwd", { signal: controller.signal }),
    ).rejects.toThrow();
    process.emit("close", 0);
  });
});
