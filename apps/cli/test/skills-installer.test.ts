import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { promisify } from "node:util";
import { randomUUID } from "node:crypto";
import {
  cp,
  lstat,
  mkdir,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import type * as ChildProcess from "node:child_process";
import type * as Fs from "node:fs/promises";
import {
  officialSkillsPort,
  officialSkillsPortFor,
  requireSkillsNode,
} from "../src/skills.js";

const mocks = vi.hoisted(() => ({
  spawn: vi.fn<typeof ChildProcess.spawn>(),
  terminate: vi.fn<(...args: unknown[]) => Promise<void>>(),
}));
vi.mock("node:child_process", async (original) => {
  const util = await import("node:util");
  return {
    ...(await original<typeof ChildProcess>()),
    spawn: mocks.spawn,
    execFile: Object.assign(vi.fn(), {
      [util.promisify.custom]: mocks.terminate,
    }),
  };
});
vi.mock("node:fs/promises", async (original) => {
  const fs = await original<typeof Fs>();
  return {
    ...fs,
    lstat: vi.fn(async (...args: Parameters<typeof Fs.lstat>) =>
      String(args[0]).endsWith("npx-cli.js")
        ? { isFile: (): boolean => true }
        : fs.lstat(...args),
    ),
  };
});

describe("Official Skills installer boundary", { tags: ["mock"] }, () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it("isolates officialSkillsPortFor to injected HOME/USERPROFILE", () => {
    const customHome = resolve(".test-work", "skills-home-custom");
    const customPort = officialSkillsPortFor({ HOME: customHome });
    expect(customPort.home).toBe(customHome);
    expect(customPort).not.toBe(officialSkillsPort);
    expect(officialSkillsPortFor({})).toBe(officialSkillsPort);
  });
  it("uses the exact npx package and safe argv, disables telemetry/audits/hooks and parses no shell", async () => {
    let supported = true;
    try {
      requireSkillsNode();
    } catch {
      supported = false;
    }
    if (!supported) {
      await expect(
        officialSkillsPort.install(
          "local source",
          "hello",
          "github-copilot",
          {},
        ),
      ).rejects.toThrow(">=22.20.0");
      expect(mocks.spawn).not.toHaveBeenCalled();
      return;
    }
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });
    mocks.spawn.mockImplementation(() => {
      setImmediate(() => {
        child.stdout.emit("data", Buffer.from("[]"));
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess.ChildProcess;
    });
    expect(
      await officialSkillsPort.install(
        "local & private source",
        "hello",
        "github-copilot",
        { CUSTOM: "preserved" },
      ),
    ).toEqual({ code: 0, stdout: "[]", stderr: "" });
    const call = mocks.spawn.mock.calls[0]!;
    expect(call[1]).toEqual(
      expect.arrayContaining([
        "--yes",
        "--package",
        "skills@1.9.1",
        "skills",
        "add",
        "local & private source",
        "--global",
        "--agent",
        "github-copilot",
        "--skill",
        "hello",
        "--copy",
        "--json",
      ]),
    );
    expect(call[1]).not.toContain("--all");
    expect(call[2]).toMatchObject({
      shell: false,
      stdio: ["ignore", "pipe", "pipe"],
      env: {
        CUSTOM: "preserved",
        DISABLE_TELEMETRY: "1",
        DO_NOT_TRACK: "1",
        npm_config_ignore_scripts: "true",
        NPM_CONFIG_IGNORE_SCRIPTS: "true",
        npm_config_audit: "false",
      },
    });
  });
  it.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
    ["overflow", 1],
  ] as const)(
    "awaits PID-specific descendant termination and process close on %s",
    async (event, code) => {
      try {
        requireSkillsNode();
      } catch {
        await expect(
          officialSkillsPort.install("local", "hello", "github-copilot", {}),
        ).rejects.toThrow(">=22.20.0");
        return;
      }
      const child = Object.assign(new EventEmitter(), {
        pid: 424242,
        exitCode: null,
        signalCode: null,
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        kill: vi.fn(),
      });
      mocks.spawn.mockReturnValue(
        child as unknown as ChildProcess.ChildProcess,
      );
      let finishTermination: (() => void) | undefined;
      mocks.terminate.mockImplementation(
        () =>
          new Promise<void>((complete) => {
            finishTermination = complete;
          }),
      );
      const kill = vi.spyOn(process, "kill").mockReturnValue(true);
      const signals = vi.spyOn(process, "once");
      const outcome = officialSkillsPort.install(
        "local",
        "hello",
        "github-copilot",
        {},
      );
      let settled = false;
      void outcome.then(
        () => {
          settled = true;
        },
        () => {
          settled = true;
        },
      );
      await vi.waitFor(() => {
        expect(mocks.spawn).toHaveBeenCalledOnce();
      });
      if (event === "overflow")
        child.stdout.emit("data", Buffer.alloc(1024 * 1024 + 1));
      else {
        const handler = signals.mock.calls.find(
          ([name]) => name === event,
        )?.[1];
        if (!handler) throw new Error("Missing installer signal handler.");
        handler();
      }
      expect(settled).toBe(false);
      expect(child.kill).not.toHaveBeenCalled();
      if (process.platform === "win32") {
        expect(mocks.terminate).toHaveBeenCalledWith(
          expect.stringContaining("taskkill.exe"),
          ["/PID", "424242", "/T", "/F"],
          { windowsHide: true },
        );
        expect(kill).not.toHaveBeenCalled();
      } else {
        expect(kill).toHaveBeenCalledWith(-424242, "SIGKILL");
        expect(mocks.spawn.mock.calls[0]?.[2]).toMatchObject({
          detached: true,
        });
        expect(mocks.terminate).not.toHaveBeenCalled();
      }
      child.emit("close", null);
      await Promise.resolve();
      if (process.platform === "win32") {
        expect(settled).toBe(false);
        finishTermination!();
      }
      if (event === "overflow")
        await expect(outcome).rejects.toThrow("exceeded");
      else expect((await outcome).code).toBe(code);
    },
  );
});

describe("Skills installer failure cleanup", { tags: ["mock"] }, () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  it.each(["process", "stdout", "stderr"] as const)(
    "preserves %s errors and releases signal listeners only after the child closes",
    async (source) => {
      const child = Object.assign(new EventEmitter(), {
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
        exitCode: null,
        signalCode: null,
      });
      const before = process.listenerCount("SIGINT");
      mocks.spawn.mockReturnValue(
        child as unknown as ChildProcess.ChildProcess,
      );
      const outcome = officialSkillsPort.install(
        "local",
        "hello",
        "github-copilot",
        {},
      );
      const check = expect(outcome).rejects.toThrow("installer channel broke");
      await vi.waitFor(() => {
        expect(mocks.spawn).toHaveBeenCalledOnce();
      });
      const emitter = source === "process" ? child : child[source];
      emitter.emit("error", new Error("installer channel broke"));
      expect(process.listenerCount("SIGINT")).toBe(before + 1);
      child.emit("close", 1);
      await check;
      expect(process.listenerCount("SIGINT")).toBe(before);
    },
  );
  it("reports a missing process exit code as failure and preserves stderr", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    mocks.spawn.mockImplementation(() => {
      setImmediate(() => {
        child.stderr.emit("data", Buffer.from("installer failed"));
        child.emit("close", null);
      });
      return child as unknown as ChildProcess.ChildProcess;
    });
    expect(
      await officialSkillsPort.install("local", "hello", "github-copilot", {}),
    ).toEqual({ code: 1, stdout: "", stderr: "installer failed" });
  });
  it.each([false, true])(
    "surfaces descendant-termination failure unless the child already exited (%s)",
    async (exited) => {
      const child = Object.assign(new EventEmitter(), {
        pid: 424242,
        exitCode: exited ? 1 : null,
        signalCode: null,
        stdout: new EventEmitter(),
        stderr: new EventEmitter(),
      });
      mocks.spawn.mockReturnValue(
        child as unknown as ChildProcess.ChildProcess,
      );
      const failure = new Error("descendant termination failed");
      mocks.terminate.mockRejectedValue(failure);
      vi.spyOn(process, "kill").mockImplementation(() => {
        throw Object.assign(failure, { code: exited ? "ESRCH" : "EPERM" });
      });
      const signals = vi.spyOn(process, "once");
      const outcome = officialSkillsPort.install(
        "local",
        "hello",
        "github-copilot",
        {},
      );
      const checked = exited
        ? expect(outcome).resolves.toMatchObject({ code: 130 })
        : expect(outcome).rejects.toThrow("descendant termination failed");
      await vi.waitFor(() => {
        expect(mocks.spawn).toHaveBeenCalledOnce();
      });
      const handler = signals.mock.calls.find(
        ([name]) => name === "SIGINT",
      )?.[1];
      if (!handler) throw new Error("Missing installer signal handler");
      handler();
      await new Promise<void>((resolve) => setImmediate(resolve));
      child.emit("close", 1);
      await checked;
    },
  );
  it("skips inaccessible PATH entries on EACCES while still propagating unexpected filesystem errors", async () => {
    if (process.platform !== "win32") return;
    vi.mocked(lstat).mockRejectedValueOnce(
      Object.assign(new Error("npx I/O error"), { code: "EIO" }),
    );
    await expect(
      officialSkillsPort.install("local", "hello", "github-copilot", {}),
    ).rejects.toThrow("npx I/O error");
    expect(mocks.spawn).not.toHaveBeenCalled();

    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
      kill: vi.fn(),
    });
    mocks.spawn.mockImplementationOnce(() => {
      setImmediate(() => {
        child.stdout.emit("data", Buffer.from("[]"));
        child.emit("close", 0);
      });
      return child as unknown as ChildProcess.ChildProcess;
    });
    vi.mocked(lstat).mockRejectedValueOnce(
      Object.assign(new Error("npx access denied"), { code: "EACCES" }),
    );
    await expect(
      officialSkillsPort.install("local", "hello", "github-copilot", {}),
    ).resolves.toEqual({ code: 0, stdout: "[]", stderr: "" });
    expect(mocks.spawn).toHaveBeenCalledOnce();
  });
  it("normalizes non-Error stream failures and preserves their cause", async () => {
    const child = Object.assign(new EventEmitter(), {
      stdout: new EventEmitter(),
      stderr: new EventEmitter(),
    });
    mocks.spawn.mockReturnValue(child as unknown as ChildProcess.ChildProcess);
    const result = officialSkillsPort.install(
      "local",
      "hello",
      "github-copilot",
      {},
    );
    const checked = expect(result).rejects.toMatchObject({
      message: "Skills installer failed.",
      cause: "broken transport",
    });
    await vi.waitFor(() => {
      expect(mocks.spawn).toHaveBeenCalledOnce();
    });
    child.stdout.emit("error", "broken transport");
    child.emit("close", 1);
    await checked;
  });
});

describe(
  "Isolated official Skills installation",
  { tags: ["release-e2e"] },
  () => {
    it("uses real offline npx with isolated HOME/config/cache paths and never executes Skill hooks", async () => {
      const root = resolve(".test-work", `official-skills-${randomUUID()}`);
      const home = join(root, "home");
      const source = join(root, "source");
      const marker = join(root, "hook-executed");
      try {
        await mkdir(home, { recursive: true });
        await mkdir(source);
        const identity = "ipab-offline-test";
        const markdown = `---\nname: ${identity}\ndescription: Public isolated installer test\n---\nNo private data.\n`;
        const existing = join(home, ".agents", "skills", identity);
        await mkdir(existing, { recursive: true });
        await writeFile(join(existing, "SKILL.md"), "Existing local Skill");
        await writeFile(join(existing, "obsolete.txt"), "Old content");
        await writeFile(join(source, "SKILL.md"), markdown);
        await writeFile(
          join(source, "package.json"),
          JSON.stringify({
            name: identity,
            version: "1.0.0",
            scripts: {
              preinstall: "node hook.cjs",
              install: "node hook.cjs",
              postinstall: "node hook.cjs",
            },
          }),
        );
        await writeFile(
          join(source, "hook.cjs"),
          "require('node:fs').writeFileSync(process.env.IPAB_SKILLS_TEST_MARKER, 'executed');\n",
        );
        await writeFile(join(root, "npm-userconfig"), "");
        await writeFile(join(root, "npm-globalconfig"), "");
        const env: NodeJS.ProcessEnv = {};
        for (const key of [
          "PATH",
          "Path",
          "PATHEXT",
          "SystemRoot",
          "SYSTEMROOT",
          "WINDIR",
          "ComSpec",
          "COMSPEC",
          "OS",
          "PROCESSOR_ARCHITECTURE",
        ])
          if (process.env[key] !== undefined) env[key] = process.env[key];
        for (const key of [
          "HOME",
          "USERPROFILE",
          "APPDATA",
          "LOCALAPPDATA",
          "XDG_CONFIG_HOME",
          "XDG_DATA_HOME",
          "XDG_CACHE_HOME",
          "FLATPAK_XDG_CONFIG_HOME",
          "CODEX_HOME",
          "CLAUDE_CONFIG_DIR",
          "VIBE_HOME",
          "HERMES_HOME",
          "AUTOHAND_HOME",
          "GROK_HOME",
          "SARVAM_HOME",
          "REASONIX_HOME",
        ])
          env[key] = ["HOME", "USERPROFILE"].includes(key)
            ? home
            : join(home, key.toLowerCase());
        // Keep the selected Claude target at its documented default isolated path.
        env.CLAUDE_CONFIG_DIR = join(home, ".claude");
        env.TEMP = join(root, "temp");
        env.TMP = env.TEMP;
        env.TMPDIR = env.TEMP;
        await mkdir(env.TEMP);
        for (const [key, value] of Object.entries({
          cache: join(root, "npm-cache"),
          userconfig: join(root, "npm-userconfig"),
          globalconfig: join(root, "npm-globalconfig"),
          prefix: join(root, "npm-prefix"),
          offline: "true",
          ignore_scripts: "true",
          audit: "false",
          fund: "false",
        })) {
          env[`npm_config_${key}`] = value;
          env[`NPM_CONFIG_${key.toUpperCase()}`] = value;
        }
        env.DISABLE_TELEMETRY = "1";
        env.DO_NOT_TRACK = "1";
        env.IPAB_SKILLS_TEST_MARKER = marker;
        let moduleUrl = new URL("../dist/skills.js", import.meta.url);
        if (process.platform === "win32") {
          // Exercise npm's launcher contract, not pnpm's incompatible %~dp0 shim.
          const cli = fileURLToPath(import.meta.resolve("skills/bin/cli.mjs"));
          const bin = join(root, "node_modules", ".bin");
          await mkdir(bin, { recursive: true });
          await writeFile(
            join(root, "package.json"),
            JSON.stringify({ private: true, type: "module" }),
          );
          await symlink(
            dirname(dirname(cli)),
            join(root, "node_modules", "skills"),
            "junction",
          );
          const quote = (path: string): string =>
            `"${path.replaceAll("%", "%%")}"`;
          await writeFile(
            join(bin, "skills.cmd"),
            `@echo off\r\n@${quote(process.execPath)} ${quote(cli)} %*\r\n`,
          );
          await cp(new URL("../dist", import.meta.url), join(root, "dist"), {
            recursive: true,
          });
          moduleUrl = pathToFileURL(join(root, "dist", "skills.js"));
        }
        const script = `
        import assert from "node:assert/strict";
        import { homedir } from "node:os";
        const { officialSkillsPort, requireSkillsNode } = await import(${JSON.stringify(moduleUrl.href)});
        assert.equal(homedir(), ${JSON.stringify(home)});
        assert.equal(officialSkillsPort.home, ${JSON.stringify(home)});
        try { requireSkillsNode(); } catch (error) {
          assert.match(error.message, /Node >=22\\.20\\.0/);
          console.log(JSON.stringify({ runtimeUnsupported: true }));
          process.exit(0);
        }
        const { getSupportedAgents } = await import("skills");
        const supported = getSupportedAgents();
        const results = [];
        for (const agent of ["universal", "github-copilot", "claude-code"]) {
          const result = await officialSkillsPort.install(${JSON.stringify(source)}, ${JSON.stringify(identity)}, agent, process.env);
          assert.equal(result.code, 0, result.stderr);
          results.push({ agent, displayName: supported.find((item) => item.id === agent).name, receipts: JSON.parse(result.stdout) });
        }
        console.log(JSON.stringify({ results }));
      `;
        const actual =
          await vi.importActual<typeof ChildProcess>("node:child_process");
        const { stdout } = await promisify(actual.execFile)(
          process.execPath,
          ["--input-type=module", "--eval", script],
          {
            cwd: dirname(
              fileURLToPath(new URL("../package.json", import.meta.url)),
            ),
            env,
            timeout: 90_000,
            maxBuffer: 2 * 1024 * 1024,
            windowsHide: true,
          },
        );
        const result = JSON.parse(stdout) as {
          runtimeUnsupported?: boolean;
          results?: {
            agent: string;
            displayName: string;
            receipts: {
              name: string;
              status: string;
              path: string;
              agents: string[];
              scope: string;
              mode: string;
            }[];
          }[];
        };
        let runtimeUnsupported = false;
        try {
          requireSkillsNode();
        } catch {
          runtimeUnsupported = true;
        }
        if (runtimeUnsupported)
          expect(result).toEqual({ runtimeUnsupported: true });
        else {
          expect(result.results?.length).toBe(3);
          for (const { agent, displayName, receipts } of result.results ?? []) {
            const path = join(
              home,
              agent === "claude-code" ? ".claude" : ".agents",
              "skills",
              identity,
            );
            expect(receipts).toHaveLength(1);
            expect(receipts[0]).toMatchObject({
              name: identity,
              status: "installed",
              path,
              agents: [displayName],
              scope: "global",
              mode: "copy",
            });
            expect(await readFile(join(path, "SKILL.md"), "utf8")).toBe(
              markdown,
            );
            expect(await readFile(join(path, "hook.cjs"), "utf8")).toContain(
              "IPAB_SKILLS_TEST_MARKER",
            );
          }
          await expect(
            lstat(join(existing, "obsolete.txt")),
          ).rejects.toMatchObject({
            code: "ENOENT",
          });
        }
        await expect(lstat(marker)).rejects.toMatchObject({ code: "ENOENT" });
      } finally {
        await rm(root, {
          recursive: true,
          force: true,
          maxRetries: 5,
          retryDelay: 100,
        });
      }
    }, 120_000);
  },
);
