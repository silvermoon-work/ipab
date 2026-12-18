import { EventEmitter } from "node:events";
import { dirname } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import { spawn } from "node:child_process";
import {
  closeWindowsAclWorker,
  requireAccountOnly,
  readProtected,
  saveProtected,
  type FileAccessIO,
} from "../src/node/protected-files.js";
import { runtime } from "../src/node/node-runtime.js";

vi.mock("node:fs/promises", () => ({
  lstat: vi.fn(),
  mkdir: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn(),
}));

const sentFrames: string[] = [];

function createMockWorker() {
  const child = new EventEmitter() as EventEmitter & {
    stdin: {
      write: ReturnType<typeof vi.fn>;
      end: ReturnType<typeof vi.fn>;
      ref: ReturnType<typeof vi.fn>;
      unref: ReturnType<typeof vi.fn>;
    };
    stdout: EventEmitter & {
      setEncoding: ReturnType<typeof vi.fn>;
      ref: ReturnType<typeof vi.fn>;
      unref: ReturnType<typeof vi.fn>;
    };
    stderr: EventEmitter & {
      setEncoding: ReturnType<typeof vi.fn>;
      ref: ReturnType<typeof vi.fn>;
      unref: ReturnType<typeof vi.fn>;
    };
    kill: ReturnType<typeof vi.fn>;
    ref: ReturnType<typeof vi.fn>;
    unref: ReturnType<typeof vi.fn>;
  };
  child.stdout = Object.assign(new EventEmitter(), {
    setEncoding: vi.fn(),
    ref: vi.fn(),
    unref: vi.fn(),
  });
  child.stderr = Object.assign(new EventEmitter(), {
    setEncoding: vi.fn(),
    ref: vi.fn(),
    unref: vi.fn(),
  });
  child.stdin = {
    write: vi.fn((chunk: string, callback?: (error: Error | null) => void) => {
      sentFrames.push(chunk.trimEnd());
      callback?.(null);
      queueMicrotask(() => {
        child.stdout.emit("data", "OK\n");
      });
      return true;
    }),
    end: vi.fn(),
    ref: vi.fn(),
    unref: vi.fn(),
  };
  child.kill = vi.fn();
  child.ref = vi.fn();
  child.unref = vi.fn();
  queueMicrotask(() => {
    child.stdout.emit("data", "READY\n");
  });
  return child;
}

vi.mock("node:child_process", () => ({
  spawn: vi.fn(() => createMockWorker()),
}));
const regular = (mode = 0o600, uid = 1000) => ({
  mode,
  uid,
  isFile: () => true,
  isDirectory: () => false,
  isSymbolicLink: () => false,
});
describe("account-only secret files", { tags: ["mock"] }, () => {
  beforeEach(() => {
    closeWindowsAclWorker();
    sentFrames.length = 0;
    vi.clearAllMocks();
    vi.mocked(lstat).mockResolvedValue(
      regular() as Awaited<ReturnType<typeof lstat>>,
    );
    vi.mocked(readFile).mockResolvedValue("protected");
    vi.mocked(writeFile).mockResolvedValue();
    vi.mocked(mkdir).mockResolvedValue(undefined);
  });
  afterEach(() => {
    closeWindowsAclWorker();
  });
  it("requires owner-only Unix permissions and the correct UID; rejects links and special paths", async () => {
    const acl = vi.fn<FileAccessIO["acl"]>().mockResolvedValue();
    const io: FileAccessIO = {
      platform: "linux",
      uid: 1000,
      acl,
      inspect: () => Promise.resolve(regular()),
    };
    await expect(requireAccountOnly("secret", io)).resolves.toBeUndefined();
    for (const info of [
      regular(0o644),
      regular(0o600, 2000),
      { ...regular(), isSymbolicLink: () => true },
      { ...regular(), isFile: () => false },
    ]) {
      await expect(
        requireAccountOnly("secret", {
          ...io,
          inspect: () => Promise.resolve(info),
        }),
      ).rejects.toThrow();
    }
    expect(acl).not.toHaveBeenCalled();
  });
  it("checks Windows ACLs and propagates fail-closed ACL errors", async () => {
    const acl = vi.fn<FileAccessIO["acl"]>().mockResolvedValue();
    const io: FileAccessIO = {
      platform: "win32",
      uid: undefined,
      acl,
      inspect: () => Promise.resolve(regular()),
    };
    await requireAccountOnly("secret", io);
    expect(acl).toHaveBeenCalledWith("secret", false);
    acl.mockRejectedValue(new Error("broad ACL"));
    await expect(requireAccountOnly("secret", io)).rejects.toThrow("broad ACL");
  });
  it("reads only after validation and exclusively creates output under a protected directory", async () => {
    const platform = Object.getOwnPropertyDescriptor(
      runtime.process,
      "platform",
    )!;
    Object.defineProperty(runtime.process, "platform", {
      configurable: true,
      value: "win32",
    });
    try {
      expect(await readProtected("config.json")).toBe("protected");
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(spawn).toHaveBeenCalledWith(
        expect.stringMatching(/powershell\.exe$/i),
        expect.arrayContaining([
          "-NoLogo",
          "-NoProfile",
          "-NonInteractive",
          "-EncodedCommand",
        ]),
        expect.objectContaining({
          windowsHide: true,
        }),
      );
      expect(sentFrames).toEqual([
        `check\t0\t${Buffer.from("config.json", "utf8").toString("base64")}`,
      ]);
      vi.mocked(lstat).mockResolvedValue({
        ...regular(0o700),
        isDirectory: () => true,
        isFile: () => false,
      } as Awaited<ReturnType<typeof lstat>>);
      const keysDir = dirname(".keys\\owner.json");
      await saveProtected(".keys\\owner.json", "private");
      expect(writeFile).toHaveBeenCalledWith(".keys\\owner.json", "private", {
        mode: 0o600,
        flag: "wx",
      });
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(sentFrames).toEqual([
        `check\t0\t${Buffer.from("config.json", "utf8").toString("base64")}`,
        `check\t1\t${Buffer.from(keysDir, "utf8").toString("base64")}`,
        `protect\t${Buffer.from(".keys\\owner.json", "utf8").toString("base64")}`,
      ]);
      vi.mocked(mkdir).mockResolvedValue(".keys");
      await saveProtected(".keys\\new.json", "private");
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(sentFrames).toEqual([
        `check\t0\t${Buffer.from("config.json", "utf8").toString("base64")}`,
        `check\t1\t${Buffer.from(keysDir, "utf8").toString("base64")}`,
        `protect\t${Buffer.from(".keys\\owner.json", "utf8").toString("base64")}`,
        `protect\t${Buffer.from(keysDir, "utf8").toString("base64")}`,
        `check\t1\t${Buffer.from(keysDir, "utf8").toString("base64")}`,
        `protect\t${Buffer.from(".keys\\new.json", "utf8").toString("base64")}`,
      ]);
    } finally {
      Object.defineProperty(runtime.process, "platform", platform);
    }
  });
  it("enforces Windows Owner SID verification even when inherit=false and guards SystemRoot fallback (ARCH-042)", async () => {
    const platform = Object.getOwnPropertyDescriptor(
      runtime.process,
      "platform",
    )!;
    const savedSystemRoot = runtime.process.env.SystemRoot;
    const savedWindir = runtime.process.env.windir;
    Object.defineProperty(runtime.process, "platform", {
      configurable: true,
      value: "win32",
    });
    delete runtime.process.env.SystemRoot;
    delete runtime.process.env.windir;
    try {
      await requireAccountOnly("secret-key.json");
      expect(spawn).toHaveBeenCalledTimes(1);
      const [executable, args] = vi.mocked(spawn).mock.calls[0]!;
      expect(executable).toMatch(
        /^C:\\Windows[\\/]+System32[\\/]+WindowsPowerShell[\\/]+v1\.0[\\/]+powershell\.exe$/i,
      );
      const encoded = args[args.indexOf("-EncodedCommand") + 1]!;
      const decoded = Buffer.from(encoded, "base64").toString("utf16le");
      const checkIdx = decoded.indexOf("elseif ($op -eq 'check')");
      const ownerIdx = decoded.indexOf("$acl.GetOwner($sidType)", checkIdx);
      const inheritIdx = decoded.indexOf("if ($inherit)", checkIdx);
      expect(checkIdx).toBeGreaterThan(-1);
      expect(ownerIdx).toBeGreaterThan(checkIdx);
      expect(inheritIdx).toBeGreaterThan(ownerIdx);

      // Protect normalizes elevated BUILTIN\Administrators (S-1-5-32-544) owner for
      // both files and directories while rejecting foreign owners fail-closed.
      const protectIdx = decoded.indexOf("if ($op -eq 'protect')");
      const protectBlock = decoded.slice(protectIdx, checkIdx);
      expect(decoded).toContain("$identity.Owner.Value -eq 'S-1-5-32-544'");
      expect(protectBlock).toContain(
        "if ($curOwner -ne $sid.Value -and !($elevatedAdmin -and $curOwner -eq 'S-1-5-32-544'))",
      );
      expect(protectBlock).toContain(
        "throw 'Path must belong to the current OS account'",
      );
      expect(protectBlock).toContain("if ($curOwner -eq 'S-1-5-32-544')");
      expect(protectBlock).toContain("$acl.SetOwner($sid)");
      expect(protectBlock).toContain("[System.IO.Directory]::SetAccessControl");
      expect(protectBlock).toContain("[System.IO.File]::SetAccessControl");
    } finally {
      Object.defineProperty(runtime.process, "platform", platform);
      if (savedSystemRoot !== undefined)
        runtime.process.env.SystemRoot = savedSystemRoot;
      if (savedWindir !== undefined) runtime.process.env.windir = savedWindir;
    }
  });
  it("does not read a malformed secret path", async () => {
    vi.mocked(lstat).mockResolvedValue({
      ...regular(),
      isSymbolicLink: () => true,
    } as Awaited<ReturnType<typeof lstat>>);
    await expect(readProtected("link.json")).rejects.toThrow("regular file");
    expect(readFile).not.toHaveBeenCalled();
  });
});
