import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmod, lstat } from "node:fs/promises";
import { spawn } from "node:child_process";
import {
  closeWindowsAclWorker,
  protectAccountOnly,
  requireAccountOnly,
  requireAccountOnlyDirectory,
  requireAccountOnlyMany,
  type FileAccessIO,
} from "../src/node/protected-files.js";

vi.mock("../src/node/node-runtime.js", () => ({
  runtime: {
    process: {
      platform: "win32",
      env: {
        SystemRoot: "C:\\Windows",
        PSModulePath: "C:\\bad",
        HOME: "C:\\isolated-home",
        USERPROFILE: "C:\\isolated-home",
        APPDATA: "C:\\isolated-home\\AppData\\Roaming",
        LOCALAPPDATA: "C:\\isolated-home\\AppData\\Local",
        HOMEDRIVE: "C:",
        HOMEPATH: "\\isolated-home",
      },
      getuid: () => 1000,
    },
  },
}));
vi.mock("node:fs/promises", () => ({
  chmod: vi.fn().mockResolvedValue(undefined),
  lstat: vi.fn().mockResolvedValue({
    mode: 0o600,
    uid: 1000,
    isFile: () => true,
    isDirectory: () => false,
    isSymbolicLink: () => false,
  }),
  mkdir: vi.fn(),
  readFile: vi.fn(),
  writeFile: vi.fn(),
}));

type WorkerResponder = (
  frame: string,
  child: ReturnType<typeof createMockWorker>,
) => void;

const workerState = {
  frames: [] as string[],
  workers: [] as ReturnType<typeof createMockWorker>[],
  responder: ((_frame, child) => {
    queueMicrotask(() => {
      child.stdout.emit("data", "OK\n");
    });
  }) as WorkerResponder,
};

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
      const frame = chunk.trimEnd();
      workerState.frames.push(frame);
      callback?.(null);
      workerState.responder(frame, child);
      return true;
    }),
    end: vi.fn(),
    ref: vi.fn(),
    unref: vi.fn(),
  };
  child.kill = vi.fn();
  child.ref = vi.fn();
  child.unref = vi.fn();
  workerState.workers.push(child);
  queueMicrotask(() => {
    child.stdout.emit("data", "READY\n");
  });
  return child;
}

vi.mock("node:child_process", () => ({
  spawn: vi.fn(() => createMockWorker()),
}));
const file = {
  mode: 0o600,
  uid: 1000,
  isFile: () => true,
  isDirectory: () => false,
  isSymbolicLink: () => false,
};
describe("shared account-only batch permissions", { tags: ["mock"] }, () => {
  beforeEach(() => {
    closeWindowsAclWorker();
    workerState.frames.length = 0;
    workerState.workers.length = 0;
    workerState.responder = (_frame, child) => {
      queueMicrotask(() => {
        child.stdout.emit("data", "OK\n");
      });
    };
    vi.clearAllMocks();
  });
  afterEach(() => {
    closeWindowsAclWorker();
  });
  it("validates every path and batches Windows ACL checks without accepting a bad path", async () => {
    const acl = vi.fn<FileAccessIO["acl"]>().mockResolvedValue();
    const aclMany = vi
      .fn<(paths: string[]) => Promise<void>>()
      .mockResolvedValue();
    const io: FileAccessIO = {
      platform: "win32",
      uid: undefined,
      inspect: () => Promise.resolve(file),
      acl,
      aclMany,
    };
    await requireAccountOnlyMany(["parent", "key"], io);
    expect(aclMany).toHaveBeenCalledWith(["parent", "key"]);
    await requireAccountOnlyMany(["parent", "key"], {
      platform: "win32",
      uid: undefined,
      inspect: () => Promise.resolve(file),
      acl,
    });
    expect(acl).toHaveBeenCalledTimes(2);
    await expect(
      requireAccountOnlyMany(["key"], {
        ...io,
        inspect: () => Promise.resolve({ ...file, isSymbolicLink: () => true }),
      }),
    ).rejects.toThrow("regular");
    await expect(
      requireAccountOnlyMany(["key"], { ...io, platform: "linux", uid: 2000 }),
    ).rejects.toThrow("current OS account");
  });
  it("protects Unix files/directories and Windows paths without changing foreign-owned paths", async () => {
    const acl = vi.fn<FileAccessIO["acl"]>().mockResolvedValue();
    const io: FileAccessIO = {
      platform: "linux",
      uid: 1000,
      inspect: () => Promise.resolve(file),
      acl,
    };
    await protectAccountOnly("key", io);
    expect(chmod).toHaveBeenCalledWith("key", 0o600);
    await protectAccountOnly("directory", {
      ...io,
      inspect: () =>
        Promise.resolve({
          ...file,
          mode: 0o700,
          isFile: () => false,
          isDirectory: () => true,
        }),
    });
    expect(chmod).toHaveBeenCalledWith("directory", 0o700);
    await expect(
      protectAccountOnly("key", { ...io, uid: 2000 }),
    ).rejects.toThrow("belong");
    await expect(
      protectAccountOnly("link", {
        ...io,
        inspect: () => Promise.resolve({ ...file, isSymbolicLink: () => true }),
      }),
    ).rejects.toThrow("regular");
    await protectAccountOnly("key", { ...io, platform: "win32" });
    expect(acl).toHaveBeenCalledWith("key", true);
  });
  it("reuses one hidden persistent ACL worker with fixed system cwd, base64 path frames, and idle unref", async () => {
    const special = "secret [a] 'x' 中文";
    const directory = { ...file, isFile: () => false, isDirectory: () => true };

    await requireAccountOnly(special);
    await protectAccountOnly(special);
    await requireAccountOnlyMany(["parent", "key"]);
    vi.mocked(lstat).mockResolvedValueOnce(
      directory as Awaited<ReturnType<typeof lstat>>,
    );
    await requireAccountOnlyDirectory("parent");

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
        cwd: "C:\\Windows",
      }),
    );
    const spawnEnv = vi.mocked(spawn).mock.calls[0]?.[2]?.env as
      Record<string, string | undefined> | undefined;
    expect(spawnEnv).toBeDefined();
    expect(
      Object.keys(spawnEnv ?? {}).some(
        (key) => key.toLowerCase() === "psmodulepath",
      ),
    ).toBe(false);
    for (const isolated of ["HOME", "USERPROFILE", "APPDATA", "LOCALAPPDATA"]) {
      expect(spawnEnv?.[isolated]).toBe("\\\\.\\NUL");
    }

    const b64 = (s: string) => Buffer.from(s, "utf8").toString("base64");
    expect(workerState.frames).toEqual([
      `check\t0\t${b64(special)}`,
      `protect\t${b64(special)}`,
      `check\t0\t${b64("parent")}\t${b64("key")}`,
      `check\t1\t${b64("parent")}`,
    ]);
    expect(workerState.workers[0]!.unref).toHaveBeenCalled();
    expect(workerState.workers[0]!.stdin.unref).toHaveBeenCalled();
    expect(workerState.workers[0]!.stdout.unref).toHaveBeenCalled();
  });
  it("fails closed on worker ACL errors and unexpected crashes, then respawns cleanly", async () => {
    const errB64 = Buffer.from("broad ACL", "utf8").toString("base64");
    workerState.responder = (_frame, child) => {
      queueMicrotask(() => {
        child.stdout.emit("data", `ERR\t${errB64}\n`);
      });
    };
    await expect(requireAccountOnly("secret")).rejects.toThrow("broad ACL");
    expect(spawn).toHaveBeenCalledTimes(1);

    workerState.responder = (_frame, child) => {
      queueMicrotask(() => {
        child.emit("exit", 1, null);
      });
    };
    await expect(requireAccountOnly("secret")).rejects.toThrow(
      /exited unexpectedly/i,
    );
    expect(workerState.workers[0]!.kill).toHaveBeenCalled();

    workerState.responder = (_frame, child) => {
      queueMicrotask(() => {
        child.stdout.emit("data", "OK\n");
      });
    };
    await expect(requireAccountOnly("secret")).resolves.toBeUndefined();
    expect(spawn).toHaveBeenCalledTimes(2);
  });
  it("requires a real private directory and checks inheritable Windows permissions without repairing it", async () => {
    const directory = { ...file, isFile: () => false, isDirectory: () => true };
    const acl = vi.fn<FileAccessIO["acl"]>().mockResolvedValue();
    const io: FileAccessIO = {
      platform: "win32",
      uid: 1000,
      inspect: () => Promise.resolve(directory),
      acl,
    };
    await requireAccountOnlyDirectory("parent", io);
    expect(acl).toHaveBeenCalledWith("parent", false, true);
    acl.mockRejectedValueOnce(new Error("not inheritable"));
    await expect(requireAccountOnlyDirectory("parent", io)).rejects.toThrow(
      "not inheritable",
    );
    for (const info of [file, { ...directory, isSymbolicLink: () => true }]) {
      await expect(
        requireAccountOnlyDirectory("parent", {
          ...io,
          inspect: () => Promise.resolve(info),
        }),
      ).rejects.toThrow("regular directory");
    }
    await expect(
      requireAccountOnlyDirectory("parent", {
        ...io,
        platform: "linux",
        inspect: () => Promise.resolve({ ...directory, mode: 0o700 }),
      }),
    ).resolves.toBeUndefined();
    await expect(
      requireAccountOnlyDirectory("parent", {
        ...io,
        platform: "linux",
        uid: 2000,
      }),
    ).rejects.toThrow("current OS account");
    vi.mocked(lstat).mockResolvedValueOnce(
      directory as Awaited<ReturnType<typeof lstat>>,
    );
    await requireAccountOnlyDirectory("parent");
    expect(workerState.frames.at(-1)).toBe(
      `check\t1\t${Buffer.from("parent", "utf8").toString("base64")}`,
    );
  });

  it("handles empty batch, empty ERR payload, unexpected worker output, stderr on crash, error event, and close during in-flight request", async () => {
    // Empty batch does not spawn worker
    await requireAccountOnlyMany([]);
    expect(spawn).not.toHaveBeenCalled();

    // Empty ERR payload falls back to default message
    workerState.responder = (_frame, child) => {
      queueMicrotask(() => {
        child.stdout.emit("data", "ERR\t\n");
      });
    };
    await expect(requireAccountOnly("secret")).rejects.toThrow(
      "Windows ACL check failed",
    );

    // Unexpected protocol response fails and disposes worker
    workerState.responder = (_frame, child) => {
      queueMicrotask(() => {
        child.stdout.emit("data", "BOGUS\n");
      });
    };
    await expect(requireAccountOnly("secret")).rejects.toThrow(
      /Unexpected Windows ACL worker response/i,
    );

    // Worker stderr detail is surfaced on unexpected exit
    workerState.responder = (_frame, child) => {
      queueMicrotask(() => {
        child.stderr.emit("data", "access denied detail\n");
        child.emit("exit", 1, null);
      });
    };
    await expect(requireAccountOnly("secret")).rejects.toThrow(
      "access denied detail",
    );

    // Worker error event rejects pending request
    workerState.responder = (_frame, child) => {
      queueMicrotask(() => {
        child.emit("error", new Error("spawn EACCES"));
      });
    };
    await expect(requireAccountOnly("secret")).rejects.toThrow("spawn EACCES");

    // Closing worker while request is in flight rejects the pending request
    workerState.responder = () => {
      queueMicrotask(() => {
        closeWindowsAclWorker();
      });
    };
    await expect(requireAccountOnly("secret")).rejects.toThrow(/closed/i);
  });
});
