import { describe, expect, it, vi } from "vitest";
import { chmod, lstat } from "node:fs/promises";
import { execFile } from "node:child_process";
import {
  protectAccountOnly,
  requireAccountOnly,
  requireAccountOnlyDirectory,
  requireAccountOnlyMany,
  type FileAccessIO,
} from "../src/pointer/protected-files.js";

vi.mock("../src/pointer/node-runtime.js", () => ({
  runtime: { process: { platform: "win32", env: {}, getuid: () => 1000 } },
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
vi.mock("node:child_process", () => ({
  execFile: vi.fn(
    (
      _command: string,
      _args: string[],
      _options: unknown,
      callback: (error: Error | null, stdout: string, stderr: string) => void,
    ) => {
      callback(null, "", "");
    },
  ),
}));
const file = {
  mode: 0o600,
  uid: 1000,
  isFile: () => true,
  isDirectory: () => false,
  isSymbolicLink: () => false,
};
describe("shared account-only batch permissions", { tags: ["mock"] }, () => {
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
  it.each([
    { operation: "inspection", run: requireAccountOnly },
    { operation: "protection", run: protectAccountOnly },
  ])(
    "hides the default single-path ACL $operation subprocess",
    async ({ run }) => {
      const path = "secret [a] 'x'";
      await run(path);
      expect(vi.mocked(execFile).mock.calls.at(-1)?.[2]).toMatchObject({
        windowsHide: true,
        env: { IPAB_SECRET_PATH: path },
      });
    },
  );
  it("hides the default batched ACL subprocess and passes paths through the environment", async () => {
    await requireAccountOnlyMany(["parent", "key"]);
    expect(execFile).toHaveBeenCalledWith(
      "powershell.exe",
      expect.arrayContaining(["-EncodedCommand"]),
      expect.any(Object),
      expect.any(Function),
    );
    expect(vi.mocked(execFile).mock.calls.at(-1)?.[2]).toMatchObject({
      windowsHide: true,
      env: { IPAB_SECRET_PATHS: '["parent","key"]', IPAB_SECRET_INHERIT: "0" },
    });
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
    expect(vi.mocked(execFile).mock.calls.at(-1)?.[2]).toMatchObject({
      windowsHide: true,
      env: { IPAB_SECRET_PATH: "parent", IPAB_SECRET_INHERIT: "1" },
    });
  });
});
