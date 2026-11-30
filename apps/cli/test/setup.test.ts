import { afterEach, describe, expect, it, vi } from "vitest";
import { rm, mkdir, symlink } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { resolve, join, dirname } from "node:path";
import { processIO, runCli } from "../src/cli.js";
import type { Identity } from "../src/identity.js";
import type * as KuboModule from "../src/kubo.js";
import type * as IdentityModule from "../src/identity.js";
import type { InstallOptions } from "../src/kubo-install.js";
import type * as ProtectedFilesModule from "@ipab/bundle/pointer/protected-files";

const ports = vi.hoisted(() => ({
  binary:
    vi.fn<(stateDir: string, options?: InstallOptions) => Promise<string>>(),
  identity:
    vi.fn<
      (env: NodeJS.ProcessEnv, initialize?: boolean) => Promise<Identity>
    >(),
  prepare: vi.fn(),
  start: vi.fn(),
  stop: vi.fn(),
  permissions: vi.fn<(paths: string[]) => Promise<void>>(),
}));
vi.mock("@ipab/bundle/pointer/protected-files", async (original) => ({
  ...(await original<typeof ProtectedFilesModule>()),
  requireAccountOnlyMany: ports.permissions,
}));
vi.mock("../src/kubo.js", async () => ({
  ...(await vi.importActual<typeof KuboModule>("../src/kubo.js")),
  kuboBinary: ports.binary,
  prepareNode: ports.prepare,
  startNode: ports.start,
  stopNode: ports.stop,
}));
vi.mock("../src/identity.js", async () => ({
  ...(await vi.importActual<typeof IdentityModule>("../src/identity.js")),
  accountIdentity: ports.identity,
  secureNew: () => Promise.resolve(),
}));
describe("device setup", { tags: ["mock"] }, () => {
  const directories: string[] = [];
  afterEach(async () => {
    for (const directory of directories.splice(0))
      await rm(directory, { recursive: true, force: true });
    vi.clearAllMocks();
    vi.unstubAllGlobals();
  });
  it.each([
    [true, 80],
    [true, 12],
    [true, 0],
    [false, 80],
  ] as const)(
    "renders progress on stderr with TTY=%s and width=%s, then ends the line before diagnostics",
    (tty, columns) => {
      const original = process;
      const write = vi.fn();
      vi.stubGlobal(
        "process",
        new Proxy(original, {
          get(target, property, receiver) {
            if (property === "stderr") return { isTTY: tty, columns, write };
            return Reflect.get(target, property, receiver) as unknown;
          },
        }),
      );
      const first = "Kubo: 1.0/2.0 MiB (50.0%); ETA ~1s";
      const second = "Kubo: 2.0/2.0 MiB (100.0%); ETA ~0s";
      processIO.err(first, true);
      processIO.err(second, true);
      processIO.err("Verifying checksum...");
      const output = write.mock.calls.map((call) => String(call[0]));
      if (tty) {
        expect(output[0]!.startsWith("\r\x1b[2K")).toBe(true);
        expect(output[1]!.startsWith("\r\x1b[2K")).toBe(true);
        if (columns === 80 || columns === 0) {
          expect(output[0]).toBe(`\r\x1b[2K${first}`);
          expect(output[1]).toBe(`\r\x1b[2K${second}`);
        }
        expect(output[0]!.replace("\r\x1b[2K", "").length).toBeLessThan(
          columns > 1 ? columns : 80,
        );
        expect(output[1]!.replace("\r\x1b[2K", "").length).toBeLessThan(
          columns > 1 ? columns : 80,
        );
        expect(output[2]).toBe("\nVerifying checksum...\n");
      } else {
        expect(output).toEqual([
          `${first}\n`,
          `${second}\n`,
          "Verifying checksum...\n",
        ]);
        expect(output.join()).not.toContain("\x1b");
      }
    },
  );
  it("requires confirmation before any installation or identity access", async () => {
    let error = "";
    const code = await runCli(
      ["setup"],
      {
        tty: false,
        out: () => {},
        err: (text) => {
          error = text;
        },
        confirm: () => Promise.resolve(false),
      },
      {},
    );
    expect(code).toBe(1);
    expect(error).toContain("confirmation");
    expect(ports.binary).not.toHaveBeenCalled();
    expect(ports.identity).not.toHaveBeenCalled();
  });
  it("explains reuse before confirmation and leaves the device untouched when declined", async () => {
    const confirm = vi.fn<(text: string) => Promise<boolean>>(() => {
      expect(ports.binary).not.toHaveBeenCalled();
      expect(ports.identity).not.toHaveBeenCalled();
      return Promise.resolve(false);
    });
    expect(
      await runCli(
        ["setup"],
        { tty: true, out: () => {}, err: () => {}, confirm },
        {},
      ),
    ).toBe(1);
    expect(confirm).toHaveBeenCalledWith(
      expect.stringMatching(
        /create missing components.*IPAB-managed Kubo.*reused, not replaced.*No IPFS daemon/,
      ),
    );
    expect(ports.binary).not.toHaveBeenCalled();
    expect(ports.identity).not.toHaveBeenCalled();
  });
  it("is repeatable, prepares the existing identity and never accesses a daemon or Store", async () => {
    const stateDir = resolve(".test-work", `setup-${randomUUID()}`);
    directories.push(stateDir);
    const env = { HOME: resolve(`${stateDir}-home`) };
    const binary = resolve(stateDir, "ipfs.exe");
    ports.binary.mockImplementation((_stateDir, options) => {
      options?.diagnostic?.("Downloading Kubo...");
      return Promise.resolve(binary);
    });
    ports.identity.mockResolvedValue({
      publicKey: "A".repeat(43),
      privateKey: "PRIVATE-NOT-OUTPUT",
    });
    const output: string[] = [];
    const diagnostics: string[] = [];
    const io = {
      tty: false,
      out: (text: string) => {
        output.push(text);
      },
      err: (text: string) => {
        diagnostics.push(text);
      },
      confirm: () => Promise.resolve(false),
    };
    for (let i = 0; i < 2; i++)
      expect(
        await runCli(
          [
            "--json",
            "--state-dir",
            stateDir,
            "setup",
            "--yes",
            "--kubo-archive",
            "copied.zip",
          ],
          io,
          env,
        ),
      ).toBe(0);
    expect(output[0]).toBe(output[1]);
    expect(output[0]).toContain(binary.replace(/\\/g, "\\\\"));
    expect(output.join()).not.toContain("PRIVATE-NOT-OUTPUT");
    expect(ports.binary).toHaveBeenCalledWith(
      stateDir,
      expect.objectContaining({ archive: "copied.zip" }),
    );
    const options = ports.binary.mock.calls[0]?.[1];
    expect(options?.diagnostic).toBeTypeOf("function");
    expect(options?.signal).toBeInstanceOf(AbortSignal);
    expect(diagnostics).toContain("Downloading Kubo...");
    expect(diagnostics).toContain(
      "Checking the protected HOME account identity; an existing identity will be reused, and a new one created only if absent...",
    );
    expect(JSON.parse(output[0]!)).toMatchObject({ binary });
    expect(ports.identity).toHaveBeenCalledWith(env, true, true);
    expect(ports.permissions).toHaveBeenCalledWith([
      dirname(binary),
      binary,
      join(dirname(binary), "installation.json"),
    ]);
    expect(ports.prepare).not.toHaveBeenCalled();
    expect(ports.start).not.toHaveBeenCalled();
    expect(ports.stop).not.toHaveBeenCalled();
  });
  it("reports installation permission failures only during explicit setup", async () => {
    const stateDir = resolve(".test-work", `setup-${randomUUID()}`);
    directories.push(stateDir);
    ports.binary.mockResolvedValue(join(stateDir, "ipfs.exe"));
    ports.permissions.mockRejectedValueOnce(new Error("permission denied"));
    const errors: string[] = [];
    const code = await runCli(
      ["--state-dir", stateDir, "setup", "--yes"],
      {
        tty: false,
        out: () => {},
        err: (text) => {
          errors.push(text);
        },
        confirm: () => Promise.resolve(false),
      },
      {},
    );
    expect(code).toBe(1);
    expect(errors.join()).toContain("installation permission verification");
    expect(ports.identity).not.toHaveBeenCalled();
  });
  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)(
    "cancels on %s without preparing identity or leaving signal listeners",
    async (name, exitCode) => {
      const stateDir = resolve(".test-work", `setup-${randomUUID()}`);
      directories.push(stateDir);
      const listeners = process.listenerCount(name);
      ports.binary.mockImplementation((_stateDir, options) => {
        process.emit(name);
        options?.signal?.throwIfAborted();
        return Promise.resolve("unreachable");
      });
      const output: string[] = [];
      const errors: string[] = [];
      expect(
        await runCli(
          ["--state-dir", stateDir, "setup", "--yes"],
          {
            tty: false,
            out: (text) => {
              output.push(text);
            },
            err: (text) => {
              errors.push(text);
            },
            confirm: () => Promise.resolve(false),
          },
          {},
        ),
      ).toBe(exitCode);
      expect(output).toEqual([]);
      expect(errors.join()).toMatch(/Setup (interrupted|terminated)/);
      expect(ports.identity).not.toHaveBeenCalled();
      expect(process.listenerCount(name)).toBe(listeners);
    },
  );
  it("propagates checksum/install failures without initializing a replacement identity", async () => {
    const stateDir = resolve(".test-work", `setup-${randomUUID()}`);
    directories.push(stateDir);
    ports.binary.mockRejectedValue(new Error("Kubo archive checksum mismatch"));
    let error = "";
    const code = await runCli(
      ["--state-dir", stateDir, "setup", "--yes"],
      {
        tty: false,
        out: () => {},
        err: (text) => {
          error = text;
        },
        confirm: () => Promise.resolve(false),
      },
      {},
    );
    expect(code).toBe(1);
    expect(error).toContain("checksum mismatch");
    expect(ports.identity).not.toHaveBeenCalled();
  });
  it("refuses a symlinked state directory before accessing installation or account keys", async () => {
    const root = resolve(".test-work", `setup-${randomUUID()}`);
    directories.push(root);
    const target = join(root, "target"),
      state = join(root, "state");
    await mkdir(target, { recursive: true });
    await symlink(target, state, "junction");
    let error = "";
    expect(
      await runCli(
        ["--state-dir", state, "setup", "--yes"],
        {
          tty: false,
          out: () => {},
          err: (text) => {
            error = text;
          },
          confirm: () => Promise.resolve(false),
        },
        {},
      ),
    ).toBe(1);
    expect(error).toContain("regular directory");
    expect(ports.binary).not.toHaveBeenCalled();
    expect(ports.identity).not.toHaveBeenCalled();
  });
  it("distinguishes identity preparation from a verified install without leaking a private file path", async () => {
    const root = resolve(".test-work", `setup-${randomUUID()}`);
    directories.push(root);
    ports.binary.mockResolvedValue(join(root, "ipfs"));
    ports.identity.mockRejectedValueOnce(
      Object.assign(new Error("sensitive-home-path"), { code: "EACCES" }),
    );
    const error = vi.fn<(text: string) => void>();
    expect(
      await runCli(
        ["--state-dir", join(root, "state"), "setup", "--yes"],
        {
          tty: false,
          out: () => {},
          err: error,
          confirm: () => Promise.resolve(false),
        },
        { HOME: join(root, "home") },
      ),
    ).toBe(1);
    const text = error.mock.calls.flat().join();
    expect(text).toContain(
      "identity preparation (protected account identity): EACCES",
    );
    expect(text).not.toContain("sensitive-home-path");
    expect(ports.start).not.toHaveBeenCalled();
  });
});
