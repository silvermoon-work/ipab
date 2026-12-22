import { afterEach, describe, expect, it, vi } from "vitest";
import { symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { fixture } from "./helpers.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("executable entry contracts", () => {
  it.skipIf(process.platform === "win32")(
    "runs the built CLI directly through a symlink without a Node wrapper",
    { tags: ["release-e2e"] },
    async () => {
      const work = await fixture();
      try {
        const command = join(work.root, "ipab");
        await symlink(resolve("dist", "main.js"), command);
        const { stdout, stderr } = await promisify(execFile)(
          command,
          ["--help"],
          { windowsHide: true },
        );
        expect(stdout).toContain("ipab");
        expect(stderr).toMatch(
          /^(?:\(node:\d+\) ExperimentalWarning: SQLite is an experimental feature and might change at any time\n\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\n)?$/,
        );
      } finally {
        await work.cleanup();
      }
    },
  );

  it(
    "bootstrap supplies context separately and preserves actual application argv",
    { tags: ["release-e2e"] },
    async () => {
      const work = await fixture();
      const argv = process.argv;
      const send = Object.getOwnPropertyDescriptor(process, "send");
      const channel = Object.getOwnPropertyDescriptor(process, "channel");
      const messages = new Set(process.listeners("message"));
      const disconnect = new Set(process.listeners("disconnect"));
      try {
        process.argv = [process.execPath, "bootstrap"];
        await expect(import("../src/child.js")).rejects.toThrow(
          "dedicated context channel",
        );
        vi.resetModules();
        const entry = join(work.root, "app.cjs");
        await writeFile(
          entry,
          "globalThis.__ipabTest = { argv: process.argv.slice(2), context: typeof ipab.readFile, entry: process.argv[1] };",
        );
        process.argv = [
          process.execPath,
          "bootstrap",
          entry,
          "--help",
          "--",
          "a b",
        ];
        const sendFrame = vi.fn(
          (
            frame: { id: number; operation: string },
            callback: (error: Error | null) => void,
          ) => {
            process.emit(
              "message",
              {
                version: 1,
                kind: "rpc.reply",
                id: frame.id,
                result:
                  frame.operation === "handshake"
                    ? {
                        abiVersion: 1,
                        appCid: "app-identity",
                        capabilities: ["vfs", "output", "channels"],
                      }
                    : frame.operation === "identity"
                      ? "app-identity"
                      : null,
              },
              undefined,
            );
            callback(null);
          },
        );
        Object.defineProperty(process, "send", {
          configurable: true,
          writable: true,
          value: sendFrame,
        });
        Object.defineProperty(process, "channel", {
          configurable: true,
          writable: true,
          value: { ref: vi.fn(), unref: vi.fn() },
        });
        await import("../src/child.js");
        expect((globalThis as Record<string, unknown>).__ipabTest).toEqual({
          argv: ["--help", "--", "a b"],
          context: "function",
          entry,
        });
        await (
          globalThis.ipab as unknown as {
            output: { link(path: string, cid: string): Promise<void> };
          }
        ).output.link("file", "identity");
        expect(sendFrame).toHaveBeenCalledWith(
          expect.objectContaining({ operation: "link" }),
          expect.any(Function),
        );
        process.emit("disconnect");
      } finally {
        process.argv = argv;
        if (send) Object.defineProperty(process, "send", send);
        else Reflect.deleteProperty(process, "send");
        if (channel) Object.defineProperty(process, "channel", channel);
        else Reflect.deleteProperty(process, "channel");
        for (const listener of process.listeners("message"))
          if (!messages.has(listener)) process.off("message", listener);
        for (const listener of process.listeners("disconnect"))
          if (!disconnect.has(listener)) process.off("disconnect", listener);
        Reflect.deleteProperty(globalThis, "__ipabTest");
        await work.cleanup();
      }
    },
  );

  it(
    "main propagates the CLI status without inventing success",
    { tags: ["mock"] },
    async () => {
      const code = process.exitCode;
      const argv = process.argv;
      const run = vi.fn().mockResolvedValue(7);
      vi.doMock("../src/cli.js", () => ({ runCli: run }));
      try {
        process.argv = [process.execPath, "main", "exec", "identity", "--help"];
        await import("../src/main.js");
        expect(run).toHaveBeenCalledWith(["exec", "identity", "--help"]);
        expect(process.exitCode).toBe(7);
      } finally {
        process.argv = argv;
        process.exitCode = code;
        vi.doUnmock("../src/cli.js");
      }
    },
  );

  it(
    "main fast-paths bare --version from package.json and falls back to runCli when version cannot be read",
    { tags: ["mock"] },
    async () => {
      const code = process.exitCode;
      const argv = process.argv;
      const run = vi.fn().mockResolvedValue(0);
      const stdout = vi
        .spyOn(process.stdout, "write")
        .mockImplementation(() => true);
      vi.doMock("../src/cli.js", () => ({ runCli: run }));
      try {
        // 1. Happy fast-path: reads package.json version and does not invoke runCli
        vi.resetModules();
        process.argv = [process.execPath, "main", "--version"];
        await import("../src/main.js");
        expect(stdout).toHaveBeenCalledWith(expect.stringMatching(/^\d+\.\d+/));
        expect(process.exitCode).toBe(0);
        expect(run).not.toHaveBeenCalled();

        // 2. Non-string version in package.json -> falls back to runCli
        vi.resetModules();
        vi.doMock("node:fs/promises", () => ({
          readFile: vi.fn().mockResolvedValue(JSON.stringify({ version: 123 })),
        }));
        await import("../src/main.js");
        expect(run).toHaveBeenCalledWith(["--version"]);

        // 3. Array JSON in package.json -> falls back to runCli
        run.mockClear();
        vi.resetModules();
        vi.doMock("node:fs/promises", () => ({
          readFile: vi.fn().mockResolvedValue("[]"),
        }));
        await import("../src/main.js");
        expect(run).toHaveBeenCalledWith(["--version"]);

        // 4. readFile throws -> catches and falls back to runCli
        run.mockClear();
        vi.resetModules();
        vi.doMock("node:fs/promises", () => ({
          readFile: vi.fn().mockRejectedValue(new Error("read failed")),
        }));
        await import("../src/main.js");
        expect(run).toHaveBeenCalledWith(["--version"]);
      } finally {
        process.argv = argv;
        process.exitCode = code;
        vi.doUnmock("../src/cli.js");
        vi.doUnmock("node:fs/promises");
      }
    },
  );

  it(
    "process IO sends primary output and diagnostics to distinct streams; confirmation closes its reader",
    { tags: ["mock"] },
    async () => {
      const question = vi
        .fn()
        .mockResolvedValueOnce("yes")
        .mockRejectedValueOnce(new Error("input failed"));
      const close = vi.fn();
      vi.doMock("node:readline/promises", () => ({
        createInterface: () => ({ question, close }),
      }));
      vi.resetModules();
      const origStdinTty = Object.getOwnPropertyDescriptor(
        process.stdin,
        "isTTY",
      );
      const origStderrTty = Object.getOwnPropertyDescriptor(
        process.stderr,
        "isTTY",
      );
      Object.defineProperty(process.stdin, "isTTY", {
        value: true,
        configurable: true,
      });
      Object.defineProperty(process.stderr, "isTTY", {
        value: true,
        configurable: true,
      });
      try {
        const { processIO } = await import("../src/cli.js");
        const stdout = vi
          .spyOn(process.stdout, "write")
          .mockImplementation(() => true);
        const stderr = vi
          .spyOn(process.stderr, "write")
          .mockImplementation(() => true);
        processIO.out("value");
        processIO.err("diagnostic");
        expect(stdout).toHaveBeenCalledWith("value\n");
        expect(stderr).toHaveBeenCalledWith("diagnostic\n");
        expect(await processIO.confirm("delete?")).toBe(true);
        await expect(processIO.confirm("delete?")).rejects.toThrow(
          "input failed",
        );
        const controller = new AbortController();
        question.mockResolvedValueOnce("y");
        expect(await processIO.confirm("ok?", controller.signal)).toBe(true);
        Object.defineProperty(process.stdin, "isTTY", {
          value: false,
          configurable: true,
        });
        expect(await processIO.confirm("non-tty?")).toBe(false);
        expect(close).toHaveBeenCalledTimes(3);
      } finally {
        if (origStdinTty)
          Object.defineProperty(process.stdin, "isTTY", origStdinTty);
        else delete (process.stdin as { isTTY?: boolean }).isTTY;
        if (origStderrTty)
          Object.defineProperty(process.stderr, "isTTY", origStderrTty);
        else delete (process.stderr as { isTTY?: boolean }).isTTY;
        vi.doUnmock("node:readline/promises");
      }
    },
  );
});
