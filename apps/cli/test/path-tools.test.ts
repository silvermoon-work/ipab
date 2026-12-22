import { win32 } from "node:path";
import { describe, expect, it } from "vitest";
import {
  isIgnorableLookupError,
  parsePathDirectories,
  resolveNpxCommand,
  runnerNameForEntry,
  stripSurroundingQuotes,
} from "../src/path-tools.js";

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

describe("Windows PATH tool resolution (ARCH-057)", { tags: ["unit"] }, () => {
  it("strips surrounding quotes and deduplicates PATH directories across platforms", () => {
    expect(stripSurroundingQuotes('  "C:\\Program Files\\nodejs"  ')).toBe(
      "C:\\Program Files\\nodejs",
    );
    expect(
      parsePathDirectories(
        {
          Path: ' ; "C:\\Program Files\\nodejs" ; c:\\program files\\nodejs ; "D:\\Tools" ; ',
        },
        "win32",
      ),
    ).toEqual(["C:\\Program Files\\nodejs", "D:\\Tools"]);
    expect(
      parsePathDirectories(
        { PATH: '/usr/local/bin:"/opt/Node":/usr/local/bin:' },
        "linux",
      ),
    ).toEqual(["/usr/local/bin", "/opt/Node"]);
  });

  it("matches npm and pnpm executable names case-insensitively", () => {
    expect(runnerNameForEntry("C:\\Volta\\PNPM.EXE")).toBe("pnpm");
    expect(runnerNameForEntry("C:\\Tools\\Pnpm.Cjs")).toBe("pnpm");
    expect(runnerNameForEntry("C:\\Tools\\PNPM.MJS")).toBe("pnpm");
    expect(runnerNameForEntry("/usr/local/bin/pnpm")).toBe("pnpm");
    expect(runnerNameForEntry("C:\\nodejs\\NPM-CLI.JS")).toBe("npm");
    expect(runnerNameForEntry("C:\\Volta\\NPM.EXE")).toBe("npm");
    expect(runnerNameForEntry("/usr/lib/node_modules/npm/bin/npm-cli.js")).toBe(
      "npm",
    );
    expect(runnerNameForEntry("C:\\Tools\\yarn.exe")).toBeUndefined();
  });

  it("classifies transient PATH lookup errors as ignorable and fatal ones as non-ignorable", () => {
    for (const code of [
      "ENOENT",
      "ENOTDIR",
      "EACCES",
      "EPERM",
      "EINVAL",
      "ENAMETOOLONG",
      "ELOOP",
    ]) {
      expect(isIgnorableLookupError(errno(code))).toBe(true);
    }
    expect(isIgnorableLookupError(errno("EIO"))).toBe(false);
    expect(isIgnorableLookupError(new Error("boom"))).toBe(false);
    expect(isIgnorableLookupError(null)).toBe(false);
  });

  it("resolves npx-cli.js via npm_execpath first, strips quotes, and tolerates EACCES/EINVAL PATH entries", async () => {
    await expect(resolveNpxCommand({ platform: "linux" })).resolves.toEqual({
      command: "npx",
      prefix: [],
    });

    const siblingNpx = win32.join("C:\\custom\\npm\\bin", "npx-cli.js");
    await expect(
      resolveNpxCommand({
        platform: "win32",
        execPath: "C:\\nodejs\\node.exe",
        env: { npm_execpath: '"C:\\custom\\npm\\bin\\NPM-CLI.JS"' },
        inspect: (target) =>
          target === siblingNpx
            ? Promise.resolve({ isFile: () => true })
            : Promise.reject(errno("ENOENT")),
      }),
    ).resolves.toEqual({
      command: "C:\\nodejs\\node.exe",
      prefix: [siblingNpx],
    });

    const quotedDir = "C:\\Program Files\\nodejs";
    const expectedEntry = win32.join(
      quotedDir,
      "node_modules",
      "npm",
      "bin",
      "npx-cli.js",
    );
    const seen: string[] = [];
    await expect(
      resolveNpxCommand({
        platform: "win32",
        execPath: "C:\\no-npm\\node.exe",
        env: {
          PATH: `Z:\\offline-share;C:\\denied;"${quotedDir}"`,
        },
        inspect: (target) => {
          seen.push(target);
          if (target.startsWith("Z:\\")) return Promise.reject(errno("EINVAL"));
          if (target.startsWith("C:\\denied"))
            return Promise.reject(errno("EACCES"));
          if (target === expectedEntry) {
            return Promise.resolve({ isFile: () => true });
          }
          return Promise.reject(errno("ENOENT"));
        },
      }),
    ).resolves.toEqual({
      command: "C:\\no-npm\\node.exe",
      prefix: [expectedEntry],
    });
    expect(seen).toContain(expectedEntry);

    await expect(
      resolveNpxCommand({
        platform: "win32",
        execPath: "C:\\empty\\node.exe",
        env: { PATH: "C:\\missing" },
        inspect: () => Promise.reject(errno("ENOENT")),
      }),
    ).rejects.toThrow(/Cannot locate npm's npx-cli\.js/);

    // POSIX fast-path
    await expect(resolveNpxCommand({ platform: "linux" })).resolves.toEqual({
      command: "npx",
      prefix: [],
    });

    // Direct npx-cli.js in npm_execpath
    const directNpx = "C:\\custom\\npm\\bin\\npx-cli.js";
    await expect(
      resolveNpxCommand({
        platform: "win32",
        execPath: "C:\\nodejs\\node.exe",
        env: { npm_execpath: directNpx },
        inspect: (target) =>
          target === directNpx
            ? Promise.resolve({ isFile: () => true })
            : Promise.reject(errno("ENOENT")),
      }),
    ).resolves.toEqual({
      command: "C:\\nodejs\\node.exe",
      prefix: [directNpx],
    });

    // Directory candidate (isFile() === false) skipped, non-ignorable error rethrows
    await expect(
      resolveNpxCommand({
        platform: "win32",
        execPath: "C:\\dir-npm\\node.exe",
        env: { Path: "C:\\a;C:\\A" },
        inspect: (target) =>
          target.startsWith("C:\\dir-npm")
            ? Promise.resolve({ isFile: () => false })
            : Promise.reject(new Error("fatal-io-error")),
      }),
    ).rejects.toThrow(/fatal-io-error/);

    // parsePathDirectories POSIX & empty env & case-insensitive Windows Path
    expect(
      parsePathDirectories(
        { PATH: "/usr/bin::/usr/local/bin:/usr/bin" },
        "linux",
      ),
    ).toEqual(["/usr/bin", "/usr/local/bin"]);
    expect(parsePathDirectories({}, "linux")).toEqual([]);
    expect(parsePathDirectories({ Path: "C:\\Bin;c:\\bin;" }, "win32")).toEqual(
      ["C:\\Bin"],
    );
  });
});
