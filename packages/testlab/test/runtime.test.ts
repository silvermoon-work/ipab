import { EventEmitter } from "node:events";
import { readFile } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { runInNewContext } from "node:vm";
import { describe, expect, test, vi } from "vitest";

async function runtime(
  name: "exec" | "health",
  context: Record<string, unknown>,
) {
  const source = (
    await readFile(new URL(`../docker/${name}.mjs`, import.meta.url), "utf8")
  ).replace(/^import[^\n]*\n/, "");
  await (runInNewContext(
    `(async () => { ${source}\n })()`,
    context,
  ) as Promise<void>);
}

function command() {
  const child = Object.assign(new EventEmitter(), {
    pid: 123,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
  });
  const timers: (() => void)[] = [];
  const kill = vi.fn<(pid: number, signal: string) => void>();
  const output = vi.fn();
  const context = {
    spawn: () => child,
    process: {
      argv: [
        "node",
        "exec.mjs",
        JSON.stringify({ argv: ["node", "-v"], timeout: 10 }),
      ],
      env: {},
      stdin: new PassThrough(),
      stdout: { write: output },
      kill,
    },
    Buffer,
    setTimeout: (callback: () => void) => timers.push(callback),
    clearTimeout: vi.fn(),
  };
  return { child, timers, kill, output, context };
}

describe("container command termination", { tags: ["mock"] }, () => {
  test.each(["SIGTERM", "SIGKILL timer", "SIGKILL close"])(
    "propagates non-ESRCH failures from %s",
    async (stage) => {
      const f = command();
      await runtime("exec", f.context);
      if (stage !== "SIGTERM") f.timers[0]!();
      f.kill.mockImplementation(() => {
        throw Object.assign(new Error("not permitted"), { code: "EPERM" });
      });
      const stop =
        stage === "SIGTERM"
          ? f.timers[0]!
          : stage === "SIGKILL timer"
            ? f.timers[1]!
            : () => f.child.emit("close", 0);
      expect(stop).toThrow("not permitted");
    },
  );

  test("only tolerates process groups which have already disappeared", async () => {
    const f = command();
    f.kill.mockImplementation(() => {
      throw Object.assign(new Error("gone"), { code: "ESRCH" });
    });
    await runtime("exec", f.context);
    expect(() => {
      f.timers[0]!();
    }).not.toThrow();
    expect(() => {
      f.timers[1]!();
    }).not.toThrow();
    expect(() => f.child.emit("close", 0)).not.toThrow();
    expect(f.kill.mock.calls.map(([, signal]) => signal)).toEqual([
      "SIGTERM",
      "SIGKILL",
      "SIGKILL",
    ]);
    expect(JSON.parse(String(f.output.mock.calls[0]![0]))).toMatchObject({
      failure: "Command timed out after 10ms.",
    });
  });
});

describe("container service health diagnostics", { tags: ["mock"] }, () => {
  test.each([
    {
      name: "missing client readiness",
      accessError: new Error("ENOENT .ready"),
      expected: "ENOENT .ready",
    },
    {
      name: "TLS/network failure",
      fetchError: new Error("certificate has expired"),
      expected: "certificate has expired",
    },
    {
      name: "HTTP failure",
      response: new Response("unavailable", { status: 503 }),
      expected: "HTTP 503",
    },
    {
      name: "wrong service response",
      response: Response.json({ ok: true, protocol: "other" }),
      expected: "unexpected readiness response",
    },
  ])("reports $name to stderr", async (scenario) => {
    const output = vi.fn();
    const process = { exitCode: 0 };
    const access =
      "accessError" in scenario
        ? vi.fn().mockRejectedValue(scenario.accessError)
        : vi.fn().mockResolvedValue(undefined);
    const fetch =
      "fetchError" in scenario
        ? vi.fn().mockRejectedValue(scenario.fetchError)
        : vi
            .fn()
            .mockResolvedValue(
              "response" in scenario ? scenario.response : undefined,
            );
    await runtime("health", {
      access,
      fetch,
      process,
      console: { error: output },
      AbortSignal,
    });
    expect(process.exitCode).toBe(1);
    expect(output.mock.calls[0]?.[0]).toBe("Testlab health check failed:");
    expect(output.mock.calls[0]?.[1]).toHaveProperty(
      "message",
      expect.stringContaining(scenario.expected),
    );
  });

  test("accepts only the ready Variables protocol without error output", async () => {
    const output = vi.fn();
    const process = { exitCode: 0 };
    await runtime("health", {
      access: vi.fn().mockResolvedValue(undefined),
      fetch: vi
        .fn()
        .mockResolvedValue(
          Response.json({ ok: true, protocol: "scope-variable/1" }),
        ),
      process,
      console: { error: output },
      AbortSignal,
    });
    expect(process.exitCode).toBe(0);
    expect(output).not.toHaveBeenCalled();
  });
});
